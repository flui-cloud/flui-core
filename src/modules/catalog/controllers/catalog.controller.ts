import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  Req,
  HttpCode,
  HttpStatus,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Request } from 'express';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiParam,
  ApiQuery,
} from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { Public } from '../../auth/decorators/public.decorator';
import {
  hasApplicationLimits,
  instanceCeilingRefusal,
  instanceCeilingWithholds,
} from '../../auth/utils/credential-ceiling.util';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import {
  SERVICES_SHOWN_QUERY,
  servicesShown,
  servicesOutcome,
} from '../../applications/utils/services-taken.util';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { stripSandboxInstallPlacement } from '../../applications/utils/sandbox-placement.util';
import {
  allowsControlServer,
  controlServerClause,
} from '../../applications/deploy-clause';
import { assertInstallableInTrial } from '../../sandbox/constants/sandbox-catalog';
import { IdentityPoolResolver } from '../../app-identity/services/identity-pool.resolver';
import { CatalogService } from '../services/catalog.service';
import { CatalogInstallerService } from '../services/catalog-installer.service';
import { CatalogDependencyResolverService } from '../services/catalog-dependency-resolver.service';
import { CatalogSchemaValidatorService } from '../services/catalog-schema-validator.service';
import { CatalogInstallRepository } from '../repositories/catalog-install.repository';
import { CatalogResponseDto } from '../dto/catalog-response.dto';
import { CatalogClientResponseDto } from '../dto/catalog-client-response.dto';
import { ApplicationKind } from '../../applications/enums/application-kind.enum';
import { CatalogDetailResponseDto } from '../dto/catalog-detail-response.dto';
import { CatalogYamlResponseDto } from '../dto/catalog-yaml-response.dto';
import {
  CatalogInstallResponseDto,
  CatalogUninstallResponseDto,
} from '../dto/catalog-install-response.dto';
import { CatalogClusterCapabilitiesDto } from '../dto/catalog-cluster-capabilities.dto';
import { CatalogReusableInstanceDto } from '../dto/catalog-reusable-instance.dto';
import {
  CatalogValidateRequestDto,
  CatalogValidateResponseDto,
} from '../dto/catalog-validate.dto';
import { InstallCatalogAppDto } from '../dto/install-catalog-app.dto';
import { InstallFromYamlDto } from '../dto/install-from-yaml.dto';
import { CatalogCapacityPreviewDto } from '../dto/catalog-capacity-preview.dto';
import { ResourceAvailabilityResponseDto } from '../../infrastructure/clusters/dto/resource-availability.dto';
import { ConnectClientDto } from '../dto/connect-client.dto';
import { CatalogInstallEntity } from '../entities/catalog-install.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { DependencyChoiceDto as DependencyChoice } from '../dto/dependency-choice.dto';
import { AppUdpPortsService } from '../../applications/services/app-udp-ports.service';
import { CatalogUdpPortsPreviewDto } from '../../applications/dto/app-udp-ports.dto';
import { CatalogUdpPortsRequestDto } from '../dto/catalog-udp-ports-request.dto';
import { udpPortsOfSpec } from '../utils/catalog-ports.util';
import { CatalogTrialFitService } from '../services/catalog-trial-fit.service';
import {
  InstallResumeService,
  unfinishedOf,
} from '../services/install-resume.service';
import { canResume } from '../utils/can-resume';
import { ClusterCapacityError } from '../utils/cluster-capacity.error';
import {
  SANDBOX_TRIAL_FULL_CODE,
  trialFullMessage,
} from '../../sandbox/constants/sandbox-install-fit';

@ApiTags('Catalog')
@Controller('catalog')
export class CatalogController {
  constructor(
    private readonly catalogService: CatalogService,
    private readonly installer: CatalogInstallerService,
    private readonly dependencyResolver: CatalogDependencyResolverService,
    private readonly installRepo: CatalogInstallRepository,
    private readonly schemaValidator: CatalogSchemaValidatorService,
    private readonly applicationAccess: ApplicationAccessService,
    private readonly applications: ApplicationsRepository,
    private readonly identityPools?: IdentityPoolResolver,
    private readonly udpPorts?: AppUdpPortsService,
    @Optional() private readonly trialFit?: CatalogTrialFitService,
    @Optional() private readonly installResume?: InstallResumeService,
  ) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'List published catalog apps (public)' })
  @ApiQuery({ name: 'category', required: false })
  @ApiQuery({ name: 'appKind', enum: ApplicationKind, required: false })
  @ApiQuery({ name: 'tags', required: false, isArray: true })
  @ApiQuery({ name: 'search', required: false })
  @ApiResponse({ status: 200, type: [CatalogResponseDto] })
  async list(
    @Query('category') category?: string,
    @Query('appKind') appKind?: ApplicationKind,
    @Query('tags') tags?: string | string[],
    @Query('search') search?: string,
  ): Promise<CatalogResponseDto[]> {
    let normalizedTags: string[] | undefined;
    if (Array.isArray(tags)) normalizedTags = tags;
    else if (tags) normalizedTags = [tags];
    return this.catalogService.listPublic({
      category,
      appKind,
      tags: normalizedTags,
      search,
    });
  }

  @ApiBearerAuth()
  @Get('building-blocks')
  @ApiOperation({
    summary: 'List catalog building blocks (authed)',
    description:
      'Returns active building-block catalog apps (databases, caches, queues). These are NOT exposed on GET /catalog because they are not meant to be installed standalone — they are dependencies of composed or dependency-aware standalone apps. The install wizard uses this endpoint to populate the dependency picker for Iter 3.',
  })
  @ApiResponse({ status: 200, type: [CatalogResponseDto] })
  async listBuildingBlocks(): Promise<CatalogResponseDto[]> {
    return this.catalogService.listBuildingBlocks();
  }

  @ApiBearerAuth()
  @Get('building-blocks/:slug/reusable-instances')
  @ApiOperation({
    summary:
      'List running instances of a building block reusable as a dependency',
    description:
      'Returns applications on the given cluster that were installed as the specified building block (e.g. "postgresql") and are currently RUNNING or DEGRADED. The install wizard offers these as "reuse existing" options when a manifest declares a dependency with reuseExisting=true.',
  })
  @ApiParam({
    name: 'slug',
    description: 'Building-block catalog slug (e.g. "postgresql")',
  })
  @ApiQuery({ name: 'clusterId', required: true })
  @ApiResponse({ status: 200, type: [CatalogReusableInstanceDto] })
  async listReusableInstances(
    @Param('slug') slug: string,
    @Query('clusterId') clusterId: string,
    @Req() req: Request,
  ): Promise<CatalogReusableInstanceDto[]> {
    const user = req.user as AuthenticatedUser | undefined;
    if (!user) throw new ForbiddenException('Unauthenticated');
    return this.dependencyResolver.findReusableInstances(
      slug,
      clusterId,
      (apps) => this.writableBy(user, apps),
    );
  }

  @Public()
  @Get('schema/flui-v1.json')
  @ApiOperation({
    summary: 'Get the JSON Schema for flui/v1 catalog manifests (public)',
    description:
      'Returns the JSON Schema used by the backend (ajv) to validate catalog manifests. Frontend YAML editors (Monaco, CodeMirror) can register this schema to provide autocomplete, hover docs, and inline validation. Same schema enforced server-side, so what the editor accepts the API will accept.',
  })
  @ApiResponse({ status: 200 })
  getManifestSchema(): unknown {
    return this.schemaValidator.getSchema();
  }

  @Public()
  @Get(':slug')
  @ApiOperation({ summary: 'Get catalog app detail by slug (public)' })
  @ApiParam({ name: 'slug' })
  @ApiQuery({
    name: 'clusterId',
    required: false,
    description:
      'Optional. When provided, the response includes `installable` + `notInstallableReason` computed against the target cluster (e.g. an `exposure: internal` app on a cluster without internal hosting becomes `installable: false`). Without it, `installable` is always true.',
  })
  @ApiResponse({ status: 200, type: CatalogDetailResponseDto })
  async getDetail(
    @Param('slug') slug: string,
    @Query('clusterId') clusterId?: string,
  ): Promise<CatalogDetailResponseDto> {
    return this.catalogService.getDetailBySlug(slug, clusterId);
  }

  @Public()
  @Get(':slug/yaml')
  @ApiOperation({
    summary: 'Get the raw flui.yaml manifest of a catalog app (public)',
    description:
      'Returns the raw YAML manifest as authored, plus version and checksum. Intended for an "Advanced / Show YAML" panel in the dashboard so power users can inspect the manifest behind a catalog app.',
  })
  @ApiParam({ name: 'slug' })
  @ApiResponse({ status: 200, type: CatalogYamlResponseDto })
  async getYaml(@Param('slug') slug: string): Promise<CatalogYamlResponseDto> {
    return this.catalogService.getRawYamlBySlug(slug);
  }

  @Public()
  @Get(':slug/clients')
  @ApiOperation({
    summary:
      'List catalog apps that are clients/UIs for a given building block',
    description:
      'Returns catalog apps whose manifest declares :slug in metadata.clientFor (e.g. pgweb for postgresql, dbgate for mariadb/postgresql/valkey). Each entry carries an `isDefault` flag derived from metadata.clientDefaultFor, so the FE can pre-select the recommended client. Results are ordered with defaults first, then alphabetically.',
  })
  @ApiParam({ name: 'slug' })
  @ApiResponse({ status: 200, type: [CatalogClientResponseDto] })
  async listClients(
    @Param('slug') slug: string,
  ): Promise<CatalogClientResponseDto[]> {
    return this.catalogService.listClientsOf(slug);
  }

  @ApiBearerAuth()
  @Post('validate')
  // Reads a pasted file and answers; it touches no instance. The permission is
  // here only so the credential ceiling can see the route: every built-in role
  // holds `app:read` already.
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Validate a raw flui.yaml manifest',
    description:
      'Parses, JSON-Schema-validates (ajv, flui/v1), and runs cycle detection on a catalog manifest provided as raw YAML. Returns the canonical manifest + checksum + preview on success, or a list of errors on failure. Does not persist anything.',
  })
  @ApiResponse({ status: 200, type: CatalogValidateResponseDto })
  async validate(
    @Body() dto: CatalogValidateRequestDto,
  ): Promise<CatalogValidateResponseDto> {
    return this.catalogService.validateManifest(dto.yaml);
  }

  @ApiBearerAuth()
  @Post(':slug/capacity-preview')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Preview whether a cluster can fit a catalog install',
    description:
      'Computes the install footprint — the same options + override-aware sum the install capacity gate uses (CPU on requests, memory on limits, option-gated components included only when enabled) — and checks it against live cluster capacity. The deploy wizard calls this with the selected options/overrides and renders required/available/canDeploy, so the preview never drifts from the server-side gate. Returns the same shape as GET /clusters/:id/resource-availability.',
  })
  @ApiParam({ name: 'slug' })
  @ApiResponse({ status: 200, type: ResourceAvailabilityResponseDto })
  async capacityPreview(
    @Param('slug') slug: string,
    @Body() dto: CatalogCapacityPreviewDto,
    @Req() req: Request,
  ): Promise<ResourceAvailabilityResponseDto> {
    const user = req.user as AuthenticatedUser | undefined;
    const definition = await this.catalogService.findPublishedBySlug(
      slug,
      user?.userId,
    );
    const preview = await this.installer.previewCapacity(definition, dto);
    if (
      user &&
      this.trialFit &&
      (await this.applicationAccess.isSandboxGuest(user))
    ) {
      return this.trialFit.preview(user.userId, definition, dto, preview);
    }
    return preview;
  }

  @ApiBearerAuth()
  @Post(':slug/udp-ports')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Preview the public UDP ports a catalog install needs on a cluster',
    description:
      'For each UDP port the app publishes: whether the cluster firewall opens it, and which app on the cluster already holds it. An install never opens a port; it is opened from Cluster Firewalls by someone who manages the cluster. A port held by another app refuses the install with 409 UDP_PORT_IN_USE.',
  })
  @ApiParam({ name: 'slug' })
  @ApiResponse({ status: 200, type: CatalogUdpPortsPreviewDto })
  async udpPortsPreview(
    @Param('slug') slug: string,
    @Body() dto: CatalogUdpPortsRequestDto,
    @Req() req: Request,
  ): Promise<CatalogUdpPortsPreviewDto> {
    const user = req.user as AuthenticatedUser | undefined;
    if (!user) throw new ForbiddenException('Unauthenticated');
    const access = await this.applicationAccess.assertCanCreate(user, {
      clusterId: dto.clusterId,
      placesApplication: false,
    });
    const definition = await this.catalogService.findPublishedBySlug(
      slug,
      user.userId,
    );
    return this.udpPorts!.preview(
      dto.clusterId,
      udpPortsOfSpec(definition.manifest.spec),
      access.isSandbox,
    );
  }

  @ApiBearerAuth()
  @Get('clusters/:clusterId/capabilities')
  @ApiOperation({
    summary:
      'Check if a cluster can auto-assign domain + TLS for catalog installs',
    description:
      'Returns hasDnsZone, hasWildcardIssuer, and canAutoAssignDomain. Frontend uses this to decide whether to render "auto-assigned domain" UI or ask the user to configure DNS/TLS after install.',
  })
  @ApiParam({ name: 'clusterId' })
  @ApiResponse({ status: 200, type: CatalogClusterCapabilitiesDto })
  async getClusterCapabilities(
    @Param('clusterId') clusterId: string,
  ): Promise<CatalogClusterCapabilitiesDto> {
    return this.catalogService.getClusterCapabilities(clusterId);
  }

  @ApiBearerAuth()
  @Post('install-from-yaml')
  @RequirePermission(IAM_PERMISSION.APP_CREATE)
  // An ordinary install does not wait. Letting it onto the server of Flui does.
  @ActionCycle({
    action: 'POST /catalog/install-from-yaml',
    sentence: 'install an app from a manifest of its own',
    clause: controlServerClause,
    everyTime: { asks: allowsControlServer, only: true },
    consequence:
      'It may run beside Flui, and takes capacity from the server the control panel needs.',
    outcome: 'operation',
  })
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Install an app from a raw .flui.yaml of your own',
    description:
      'Parses and validates the provided YAML, stores it as a definition private to the caller (never listed in the shared catalog, installable and updatable only by the caller), then queues an install job. A manifest whose metadata.id is the id of an app in the shared catalog is refused with 409 before anything is written. userInput fields not provided in userInputs are auto-filled with test-safe defaults.',
  })
  @ApiResponse({ status: 202, type: CatalogInstallResponseDto })
  @ApiResponse({
    status: 409,
    description: 'metadata.id is taken by the shared catalog',
  })
  async installFromYaml(
    @Body() dto: InstallFromYamlDto,
    @Req() req: Request,
  ): Promise<CatalogInstallResponseDto> {
    const user = req.user as AuthenticatedUser | undefined;
    if (!user) throw new ForbiddenException('Unauthenticated');
    const access = await this.applicationAccess.assertCanCreate(user, {
      clusterId: dto.clusterId,
      projectId: dto.projectId,
    });
    const definition = await this.catalogService.upsertFromYaml(
      dto.yaml,
      user.userId,
    );
    const installDto: InstallCatalogAppDto = {
      clusterId: dto.clusterId,
      projectId: dto.projectId,
      displayName: dto.displayName ?? definition.name,
      domain: dto.domain,
      certChallenge: dto.certChallenge,
      certificateProvider: dto.certificateProvider,
      hostnameMode: dto.hostnameMode,
      tls: dto.tls,
      skipEndpoint: dto.skipEndpoint,
      userInputs: dto.userInputs,
      envOverrides: dto.envOverrides,
      resourceOverrides: dto.resourceOverrides,
      exposure: dto.exposure,
      authMode: dto.authMode,
      identityInstallId: dto.identityInstallId,
      options: dto.options,
      force: dto.force,
      allowMasterPlacement: dto.allowMasterPlacement,
      dependencyChoices: dto.dependencyChoices,
    };
    if (access.isSandbox) {
      stripSandboxInstallPlacement(installDto);
      await this.trialFit?.assertFits(user.userId, definition, installDto);
    }
    await this.assertMayReuse(user, installDto.dependencyChoices);
    await this.assertMayUseIdentity(user, installDto);
    return this.queueInstall(
      definition.slug,
      installDto,
      user,
      access.isSandbox,
    );
  }

  @ApiBearerAuth()
  @Post(':slug/install')
  // `assertCanCreate` in the handler already refuses anyone without
  // `app:create` on the target, so this takes nothing from anybody: the guard
  // asks the same permission without a resource, which is strictly weaker.
  // What it adds is the credential ceiling, which reads the decorator and
  // nothing else — until now a key scoped to reads installed applications.
  @RequirePermission(IAM_PERMISSION.APP_CREATE)
  @ActionCycle({
    action: 'POST /catalog/:slug/install',
    bind: ['slug'],
    sentence: 'install {slug} from the catalog',
    clause: controlServerClause,
    everyTime: { asks: allowsControlServer, only: true },
    consequence:
      'It may run beside Flui, and takes capacity from the server the control panel needs.',
    outcome: 'operation',
  })
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Install a catalog app on a cluster' })
  @ApiParam({ name: 'slug' })
  @ApiResponse({ status: 202, type: CatalogInstallResponseDto })
  async install(
    @Param('slug') slug: string,
    @Body() dto: InstallCatalogAppDto,
    @Req() req: Request,
  ): Promise<CatalogInstallResponseDto> {
    const user = req.user as AuthenticatedUser | undefined;
    await this.installer.preflight(slug, dto, user?.userId);
    const access = await this.applicationAccess.assertCanCreate(user, {
      clusterId: dto.clusterId,
      projectId: dto.projectId,
    });
    if (access.isSandbox) {
      assertInstallableInTrial(slug);
      stripSandboxInstallPlacement(dto);
      if (user && this.trialFit) {
        const definition = await this.catalogService.findPublishedBySlug(
          slug,
          user.userId,
        );
        await this.trialFit.assertFits(user.userId, definition, dto);
      }
    }
    await this.assertMayReuse(user, dto.dependencyChoices);
    await this.assertMayUseIdentity(user, dto);
    // The requirements↔cluster gate (incl. internal-hosting) now lives in
    // installer.install(), so every caller (HTTP, install-from-yaml, MCP) shares it.
    return this.queueInstall(slug, dto, user, access.isSandbox);
  }

  private async queueInstall(
    slug: string,
    dto: InstallCatalogAppDto,
    user: AuthenticatedUser | undefined,
    isSandbox: boolean,
  ): Promise<CatalogInstallResponseDto> {
    try {
      const { install } = await this.installer.install(
        slug,
        dto,
        user?.userId,
        user?.email,
      );
      return this.toResponse(install);
    } catch (error) {
      if (isSandbox && error instanceof ClusterCapacityError) {
        throw new ServiceUnavailableException({
          code: SANDBOX_TRIAL_FULL_CODE,
          message: trialFullMessage(error.appName),
        });
      }
      throw error;
    }
  }

  @ApiBearerAuth()
  @Get('installs/:id')
  @ApiOperation({ summary: 'Get install status' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: CatalogInstallResponseDto })
  async getInstall(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<CatalogInstallResponseDto> {
    const install = await this.installRepo.findById(id);
    if (
      !install ||
      !(await this.mayReadInstall(
        req.user as AuthenticatedUser | undefined,
        install,
      ))
    ) {
      throw new NotFoundException(`Install ${id} not found`);
    }
    return this.toResponse(install);
  }

  @ApiBearerAuth()
  @Post('installs/:id/connect')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Connect (or switch) a catalog client to a running building-block install',
    description:
      'Idempotent: the first call on a parked client scales it to 1 replica and wires env vars from the target building block. Subsequent calls rewrite the env entries and rolling-restart the pod so it picks up the new secretKeyRef. Credentials never flow through this API — only the target install id; the backend resolves secrets via K8s secretKeyRef within the cluster.',
  })
  @ApiParam({ name: 'id', description: 'CatalogInstall id of the client' })
  @ApiResponse({ status: 202, type: CatalogInstallResponseDto })
  async connect(
    @Param('id') id: string,
    @Body() dto: ConnectClientDto,
    @Req() req: Request,
  ): Promise<CatalogInstallResponseDto> {
    const user = req.user as AuthenticatedUser | undefined;
    await this.assertMayWriteInstall(id, user);
    await this.assertMayWriteInstall(dto.targetInstallId, user);
    const install = await this.installer.connect(
      id,
      dto.targetInstallId,
      user?.userId,
    );
    return this.toResponse(install);
  }

  @ApiBearerAuth()
  @Post('installs/:id/disconnect')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Disconnect a catalog client from the building block it is currently connected to',
    description:
      'Removes the linked env entries from the application (the externalSecretRef that bound the client to a BB Secret) and triggers a redeploy so the pod restarts in "not connected" mode (pgweb opens its native empty state, pod stays 1/1 Ready). Idempotent: the "connected" state is derived from the application env; if no linked env is present, disconnect is a no-op. To stop the client entirely, use DELETE /installs/:id instead.',
  })
  @ApiParam({ name: 'id', description: 'CatalogInstall id of the client' })
  @ApiResponse({ status: 202, type: CatalogInstallResponseDto })
  async disconnect(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<CatalogInstallResponseDto> {
    const user = req.user as AuthenticatedUser | undefined;
    await this.assertMayWriteInstall(id, user);
    const install = await this.installer.disconnect(id, user?.userId);
    return this.toResponse(install);
  }

  @ApiBearerAuth()
  @Post('installs/:id/resume')
  @RequirePermission(IAM_PERMISSION.APP_WRITE)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Finish an install that stopped short',
    description:
      'For a FAILED install whose applications exist: an image that took too long to download, or a last step that failed. It goes on from there. Applications, databases, addresses and steps already done are kept, and nothing is created twice. Follow it through `operationId`. Answers 409 when there is nothing to finish, or nothing to go on from.',
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 202, type: CatalogInstallResponseDto })
  async resume(
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<CatalogInstallResponseDto> {
    const user = req.user as AuthenticatedUser | undefined;
    const install = await this.installRepo.findById(id);
    if (!install || !(await this.mayReadInstall(user, install))) {
      throw new NotFoundException(`Install ${id} not found`);
    }
    await this.assertMayWriteInstall(id, user);
    return this.toResponse(await this.installResume.resume(id, user?.userId));
  }

  /**
   * The install-id door onto the same act `DELETE /applications/:id/install`
   * performs, and until now the two were not guarded alike: that one sits under
   * `AppAccessGuard` with `@AppAction(APP_DELETE)`, this one asked nothing at
   * all — `uninstall(installId)` looks the row up by id and proceeds, so any
   * authenticated account removed anybody's install by guessing a uuid.
   *
   * Two answers, because the questions are two. `@RequirePermission` is the one
   * the credential ceiling can see; the assertion below is the one that decides
   * *whose* install this is, per application the install owns, which is the only
   * form a selector-scoped grant can be checked in.
   */
  @ApiBearerAuth()
  @Delete('installs/:id')
  @RequirePermission(IAM_PERMISSION.APP_DELETE)
  @ActionCycle({
    action: 'DELETE /catalog/installs/:id',
    bind: ['id'],
    sentence:
      'uninstall install {id} for good — every application it owns, the ' +
      'databases created for them, and the data all of them hold',
    outcome: 'operation',
  })
  @ApiOperation({
    summary: 'Uninstall a catalog install',
    description:
      'Removes every application of the install and the databases created only ' +
      'for it, with their data. The install reads UNINSTALLING until all of ' +
      'them are gone; asking again returns the uninstall in progress.',
  })
  @ApiParam({ name: 'id' })
  @ApiQuery(SERVICES_SHOWN_QUERY)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiResponse({ status: 202, type: CatalogUninstallResponseDto })
  async uninstall(
    @Param('id') id: string,
    @Req() req: Request,
    @Query('services') services?: string,
  ): Promise<CatalogUninstallResponseDto> {
    const user = req.user as AuthenticatedUser | undefined;
    await this.assertMayUninstall(id, user);
    const { install, operation } = await this.installer.uninstall(
      id,
      user?.userId,
      { services: servicesShown(services) },
    );
    return {
      ...(await this.toResponse(install)),
      ...servicesOutcome(operation),
    };
  }

  /**
   * Every application this install owns has to be one the caller may delete.
   *
   * All of them and not one of them: uninstalling takes the whole composed set
   * away, so "reaches one component" must not authorise removing its siblings.
   * An install that names no application yet — one that failed before creating
   * anything — falls back to who asked for it, since there is no resource to ask
   * about.
   */
  private async assertMayUninstall(
    installId: string,
    user: AuthenticatedUser | undefined,
  ): Promise<void> {
    if (!user) throw new ForbiddenException('Unauthenticated');
    const install = await this.installRepo.findById(installId);
    if (!install) throw new NotFoundException(`Install ${installId} not found`);
    if (instanceCeilingWithholds(user, IAM_PERMISSION.APP_DELETE, install)) {
      throw new ForbiddenException(instanceCeilingRefusal(install.slug));
    }
    const apps = await this.applications.findByCatalogInstall(installId);
    if (!apps.length) {
      if (!user.isAdmin && install.userId && install.userId !== user.userId) {
        throw new NotFoundException(`Install ${installId} not found`);
      }
      return;
    }
    for (const app of apps) {
      await this.applicationAccess.assertCan(
        user,
        IAM_PERMISSION.APP_DELETE,
        app,
      );
    }
  }

  /**
   * `app:write` on every application of an install, for both ends of a link:
   * connecting hands the target's credentials to the client's pod. An unknown
   * install or one without applications is left to the installer to refuse.
   */
  private async assertMayWriteInstall(
    installId: string,
    user: AuthenticatedUser | undefined,
  ): Promise<void> {
    if (!user) throw new ForbiddenException('Unauthenticated');
    if (!installId) return;
    const install = await this.installRepo.findById(installId);
    for (const appId of install?.applicationIds ?? []) {
      const app = await this.applications.findById(appId);
      if (!app) continue;
      await this.applicationAccess.assertCan(
        user,
        IAM_PERMISSION.APP_WRITE,
        app,
      );
      await this.applicationAccess.assertMayStart(app);
    }
  }

  private async toResponse(
    install: CatalogInstallEntity,
  ): Promise<CatalogInstallResponseDto> {
    // connectedInstallId / connectedSlug are derived on read from the client
    // application's env (never stored on the install row) — the externalSecretRef
    // names the BB's K8s Secret, from which we resolve the BB Application and its
    // CatalogInstall id + catalog slug in one pass. This guarantees both fields
    // reflect the actual running configuration, not a potentially-stale mirror.
    const target = await this.catalogService.resolveConnectedTarget(install);
    return {
      id: install.id,
      slug: install.slug,
      displayName: install.displayName,
      catalogAppDefinitionId: install.catalogAppDefinitionId,
      clusterId: install.clusterId,
      status: install.status,
      operationId: install.operationId,
      applicationIds: install.applicationIds,
      requestedDomain: install.requestedDomain,
      resolvedFqdn: install.resolvedFqdn,
      skipEndpoint: install.skipEndpoint,
      allowMasterPlacement: install.allowMasterPlacement,
      resourceOverrides: install.resourceOverrides,
      connectedInstallId: target?.installId ?? null,
      connectedSlug: target?.slug ?? null,
      errorMessage: install.errorMessage,
      canResume: canResume(install),
      unfinished: unfinishedOf(install),
      createdAt: install.createdAt,
      updatedAt: install.updatedAt,
    };
  }

  /** Applications the caller may change: only those can be wired into an install of theirs. */
  private async writableBy(
    user: AuthenticatedUser,
    apps: ApplicationEntity[],
  ): Promise<ApplicationEntity[]> {
    const allowed = await Promise.all(
      apps.map((app) =>
        this.applicationAccess.can(user, IAM_PERMISSION.APP_WRITE, app),
      ),
    );
    return apps.filter((_, index) => allowed[index]);
  }

  /** Reusing an existing building block wires its credentials into a new app: it takes the right to change it. */
  /** Signing an app's users in with an identity install makes a client there, so it asks write on it. */
  private async assertMayUseIdentity(
    user: AuthenticatedUser | undefined,
    dto: Pick<InstallCatalogAppDto, 'authMode' | 'identityInstallId'>,
  ): Promise<void> {
    if (!dto.identityInstallId) return;
    if (dto.authMode && dto.authMode !== 'oidc') {
      throw new BadRequestException(
        'An identity install signs users in only with authMode oidc.',
      );
    }
    if (!user || !this.identityPools)
      throw new ForbiddenException('Unauthenticated');
    await this.applicationAccess.assertCan(
      user,
      'app:write',
      await this.identityPools.server(dto.identityInstallId),
    );
  }

  private async assertMayReuse(
    user: AuthenticatedUser | undefined,
    choices: DependencyChoice[] | undefined,
  ): Promise<void> {
    for (const choice of choices ?? []) {
      if (!choice.existingApplicationId) continue;
      const app = await this.applications.findById(
        choice.existingApplicationId,
      );
      if (!app || !user || !(await this.writableBy(user, [app])).length) {
        throw new ForbiddenException(
          `Application ${choice.existingApplicationId} cannot be reused by you`,
        );
      }
    }
  }

  /** An install is read by whoever started it, or by someone who may read what it created. */
  private async mayReadInstall(
    user: AuthenticatedUser | undefined,
    install: { userId?: string; applicationIds?: string[] },
  ): Promise<boolean> {
    if (!user) return false;
    const own = !!install.userId && install.userId === user.userId;
    const mayWithoutAsking = hasApplicationLimits(user)
      ? own && !install.applicationIds?.length
      : own || user.isAdmin;
    if (mayWithoutAsking) return true;
    for (const id of install.applicationIds ?? []) {
      const app = await this.applications.findById(id);
      if (
        app &&
        (await this.applicationAccess.can(user, IAM_PERMISSION.APP_READ, app))
      )
        return true;
    }
    return false;
  }
}
