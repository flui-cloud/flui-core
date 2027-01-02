import {
  ConflictException,
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bull';
import { Repository } from 'typeorm';
import { randomBytes } from 'node:crypto';
import {
  InfrastructureOperationEntity,
  OperationType,
  OperationStatus,
  OperationStep,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { OperationStepConfig } from '../../infrastructure/operations/helpers/operation-steps.helper';
import { CatalogAppDefinitionRepository } from '../repositories/catalog-app-definition.repository';
import { CatalogInstallRepository } from '../repositories/catalog-install.repository';
import { CatalogAppDefinitionEntity } from '../entities/catalog-app-definition.entity';
import { CatalogInstallEntity } from '../entities/catalog-install.entity';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import { InstallCatalogAppDto } from '../dto/install-catalog-app.dto';
import { ResourceOverridesDto } from '../dto/resource-overrides.dto';
import { CatalogCapacityPreviewDto } from '../dto/catalog-capacity-preview.dto';
import { ResourceAvailabilityResponseDto } from '../../infrastructure/clusters/dto/resource-availability.dto';
import {
  RESUMED_FROM_PASS,
  RESUMES,
  STOPPED_REMOVAL_MESSAGE,
  resumesByItself,
  removalCarried,
} from '../../applications/utils/removal-pass';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { ApplicationDeployService } from '../../applications/services/application-deploy.service';
import { limitedTo } from '../../applications/utils/services-taken.util';
import { ProjectsService } from '../../projects/projects.service';
import {
  InstancePlace,
  StackPlace,
  instanceSlug,
} from '../../stacks/core/stack-instance-names.core';
import { InstanceReferencesService } from '../../stacks/services/instance-references.service';
import { RemovalWait, standingBlock } from './standing-block';
import { BlockUsageService } from './block-usage.service';
import { CatalogLinkingService } from './catalog-linking.service';
import { CatalogService } from './catalog.service';
import { udpPortsOfSpec } from '../utils/catalog-ports.util';
import { instanceUdpPorts } from '../../stacks/stack-errors';
import {
  UDP_PORT_IN_USE,
  udpPortClash,
  udpPortClashMessage,
} from '../../../common/net/public-udp';
import { ClustersService } from '../../infrastructure/clusters/clusters.service';
import {
  CatalogManifest,
  CatalogUserInputPrompt,
} from '../interfaces/catalog-manifest.interface';
import {
  parseCpuMillicores,
  parseMemoryMB,
} from '../../topology/services/topology-k8s.helper';
import { exposureRefusal } from '../utils/catalog-exposure.util';
import {
  isOptionOn,
  resolveInstallOptions,
  declaredOptions,
} from '../utils/catalog-options.util';
import { installComponents } from '../utils/catalog-install-components';
import {
  RestoredInstall,
  restoredManifest,
} from '../utils/restored-manifest.util';
import type { InstallResume } from '../utils/last-steps';
import { ClusterCapacityError } from '../utils/cluster-capacity.error';

export const CATALOG_INSTALL_QUEUE = 'catalog-install';
export const CATALOG_INSTALL_JOB = 'install-catalog-app';
/** Not the name 0.16.0 knows: running beside this version during an update, it must not take one. */
export const CATALOG_UNINSTALL_JOB = 'uninstall-catalog-install';
/** What 0.16.0 queued before the update. */
export const EARLIER_UNINSTALL_JOB = 'uninstall-catalog-app';

export interface CatalogInstallJobData {
  installId: string;
  operationId: string;
}

export interface CatalogUninstallJobData {
  installId: string;
  operationId: string;
  /** How many passes came before this one. */
  pass?: number;
}

export const UNINSTALL_JOB_OPTIONS = {
  attempts: 1,
  timeout: 10 * 60 * 1000,
  removeOnComplete: true,
  removeOnFail: true,
};

function isOpen(operation: InfrastructureOperationEntity): boolean {
  return (
    operation.status === OperationStatus.PENDING ||
    operation.status === OperationStatus.IN_PROGRESS
  );
}

/**
 * Longer than the slowest install: one whose job ran out is not handed to
 * another worker when this one dies, and stays INSTALLING for ever.
 */
const INSTALL_JOB_TIMEOUT_MS = 60 * 60 * 1000;

@Injectable()
export class CatalogInstallerService {
  private readonly logger = new Logger(CatalogInstallerService.name);

  private readonly removalWait: RemovalWait = {
    timeoutMs: 2 * 60 * 1000,
    pollMs: 2000,
  };

  constructor(
    @InjectQueue(CATALOG_INSTALL_QUEUE)
    private readonly installQueue: Queue,
    private readonly definitionRepo: CatalogAppDefinitionRepository,
    private readonly installRepo: CatalogInstallRepository,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operationRepo: Repository<InfrastructureOperationEntity>,
    private readonly applicationsRepo: ApplicationsRepository,
    private readonly deployService: ApplicationDeployService,
    private readonly linkingService: CatalogLinkingService,
    private readonly catalogService: CatalogService,
    private readonly clustersService: ClustersService,
    private readonly blockUsage: BlockUsageService,
    private readonly projects?: ProjectsService,
    @Optional()
    private readonly instanceReferences?: InstanceReferencesService,
  ) {}

  /**
   * The checks an install request can fail on its own, without touching
   * anything: asked before a demo guest's area is taken, so a form with a
   * missing password does not hold an area another guest is waiting for.
   */
  async preflight(
    slug: string,
    dto: InstallCatalogAppDto,
    userId?: string,
  ): Promise<void> {
    const definition = await this.definitionRepo.findPublishedBySlug(
      slug,
      userId,
    );
    if (!definition) {
      throw new BadRequestException(
        `Catalog app "${slug}" not found or not published`,
      );
    }
    this.validateUserInputs(definition, dto);
    this.validateDependencyChoices(definition, dto);
    this.validateOptions(definition, dto);
    const exposureProblem = exposureRefusal(
      definition.manifest.spec as never,
      definition.appType,
      dto.exposure,
    );
    if (exposureProblem) throw new BadRequestException(exposureProblem);
  }

  async install(
    slug: string,
    dto: InstallCatalogAppDto,
    userId?: string,
    userEmail?: string,
    place?: InstancePlace | StackPlace,
    restored?: RestoredInstall,
  ): Promise<{
    install: CatalogInstallEntity;
    operation: InfrastructureOperationEntity;
  }> {
    const published = await this.definitionRepo.findPublishedBySlug(
      slug,
      userId,
    );
    if (!published) {
      throw new BadRequestException(
        `Catalog app "${slug}" not found or not published`,
      );
    }
    const definition = restored
      ? Object.assign(new CatalogAppDefinitionEntity(), published, {
          manifest: restoredManifest(
            published.manifest,
            restored,
            dto.envOverrides,
          ),
        })
      : published;

    this.validateUserInputs(definition, dto);
    this.validateDependencyChoices(definition, dto);
    this.validateOptions(definition, dto);
    const exposureProblem = exposureRefusal(
      definition.manifest.spec as never,
      definition.appType,
      dto.exposure,
    );
    if (exposureProblem) throw new BadRequestException(exposureProblem);
    // Preflight the same requirements↔cluster gate as the dashboard controller, so
    // every caller (HTTP, install-from-yaml, MCP/agent) fails fast with the structured
    // reason instead of enqueuing a job that dies at create-applications.
    await this.catalogService.assertCatalogAppInstallableOnCluster(
      definition,
      dto.clusterId,
    );
    // Capacity gate (parity with the dashboard deploy wizard): sum the resource
    // requests of every component this install will create and refuse if the cluster
    // cannot fit them within its 10% safety margin (unless autoscaling absorbs it).
    await this.assertClusterHasCapacity(
      definition,
      dto,
      place && 'stackInstanceId' in place ? place.stackInstanceId : undefined,
    );
    this.assertInstanceTakes(definition, place);
    await this.assertUdpPortsFree(definition, dto.clusterId);
    if (dto.identityInstallId) {
      await this.instanceReferences?.assertMayUseInstall(
        place && 'stackInstanceId' in place ? place : undefined,
        dto.identityInstallId,
      );
    }

    const install = await this.installRepo.create({
      catalogAppDefinitionId: definition.id,
      clusterId: dto.clusterId,
      projectId: dto.projectId ?? null,
      userId,
      userEmail,
      status: CatalogInstallStatus.PENDING,
      displayName: dto.displayName,
      ...(await this.placedAs(
        definition.slug,
        dto,
        place && 'stackInstanceId' in place ? place : undefined,
      )),
      requestedDomain: dto.domain,
      requestedCertChallenge: dto.certChallenge,
      requestedCertificateProvider: dto.certificateProvider,
      requestedHostnameMode: dto.hostnameMode,
      requestedTls: dto.tls,
      skipEndpoint: dto.skipEndpoint ?? false,
      allowMasterPlacement: dto.allowMasterPlacement ?? false,
      requestedExposure: dto.exposure,
      authMode: dto.authMode,
      identityInstallId: dto.identityInstallId ?? null,
      options: resolveInstallOptions(definition.manifest.spec, dto.options),
      userInputs: dto.userInputs ?? {},
      envOverrides: dto.envOverrides ?? {},
      dependencyChoices: dto.dependencyChoices ?? [],
      resourceOverrides: dto.resourceOverrides,
      applicationIds: [],
      ...(restored ? { restored } : {}),
      ...place,
    });

    const operationSteps = this.getInstallOperationSteps();
    const operation = this.operationRepo.create({
      operationType: OperationType.INSTALL_CATALOG_APP,
      status: OperationStatus.PENDING,
      resourceType: 'catalog-install',
      resourceName: install.displayName,
      resourceId: install.id,
      userId,
      totalSteps: operationSteps.length,
      currentStepIndex: 0,
      currentStepProgress: 0,
      metadata: {
        installId: install.id,
        installSlug: install.slug,
        catalogAppSlug: definition.slug,
        catalogAppVersion: definition.version,
        clusterId: dto.clusterId,
        operationSteps,
      },
    });
    const savedOperation = await this.operationRepo.save(operation);

    await this.installRepo.update(install.id, {
      operationId: savedOperation.id,
    });
    install.operationId = savedOperation.id;

    const jobData: CatalogInstallJobData = {
      installId: install.id,
      operationId: savedOperation.id,
    };
    await this.installQueue.add(CATALOG_INSTALL_JOB, jobData, {
      attempts: 1,
      timeout: INSTALL_JOB_TIMEOUT_MS,
    });

    this.logger.log(
      `Queued catalog install: ${definition.slug}@${definition.version} → install ${install.id}`,
    );

    return { install, operation: savedOperation };
  }

  /** Puts a failed install back in the queue, to go on from where it stopped. False when somebody else already did. */
  async queueAgain(
    install: CatalogInstallEntity,
    resume: InstallResume | null,
    userId?: string,
  ): Promise<boolean> {
    const definition = await this.definitionRepo.findById(
      install.catalogAppDefinitionId,
    );
    const operationSteps = this.getInstallOperationSteps();
    const operation = await this.operationRepo.save(
      this.operationRepo.create({
        operationType: OperationType.INSTALL_CATALOG_APP,
        status: OperationStatus.PENDING,
        resourceType: 'catalog-install',
        resourceName: install.displayName,
        resourceId: install.id,
        userId,
        totalSteps: operationSteps.length,
        currentStepIndex: 0,
        currentStepProgress: 0,
        metadata: {
          installId: install.id,
          installSlug: install.slug,
          catalogAppSlug: definition?.slug,
          catalogAppVersion: definition?.version,
          clusterId: install.clusterId,
          operationSteps,
          resumed: true,
        },
      }),
    );
    if (
      !(await this.installRepo.reopenFailed(install.id, operation.id, resume))
    ) {
      await this.operationRepo.delete(operation.id);
      return false;
    }
    const jobData: CatalogInstallJobData = {
      installId: install.id,
      operationId: operation.id,
    };
    try {
      await this.installQueue.add(CATALOG_INSTALL_JOB, jobData, {
        attempts: 1,
        timeout: INSTALL_JOB_TIMEOUT_MS,
      });
    } catch (error) {
      await this.installRepo.closeAgain(install, operation.id);
      await this.operationRepo.delete(operation.id);
      throw error;
    }
    this.logger.log(`Install ${install.id} taken up again`);
    return true;
  }

  private assertInstanceTakes(
    definition: CatalogAppDefinitionEntity,
    place: object | undefined,
  ): void {
    if (
      place &&
      'stackInstanceId' in place &&
      udpPortsOfSpec(definition.manifest.spec).length
    ) {
      throw instanceUdpPorts(definition.name);
    }
  }

  private async assertUdpPortsFree(
    definition: CatalogAppDefinitionEntity,
    clusterId: string,
  ): Promise<void> {
    const requested = udpPortsOfSpec(definition.manifest.spec);
    if (!requested.length) return;
    const clash = udpPortClash(
      requested,
      await this.applicationsRepo.findUdpPortHolders(clusterId),
    );
    if (clash) {
      throw new ConflictException({
        code: UDP_PORT_IN_USE,
        message: udpPortClashMessage(clash),
      });
    }
  }

  /**
   * Internal path to install a building block. Bypasses the public BUILDING_BLOCK
   * reject in {@link install}. Used by the dependency resolver (Iter 3) and by
   * integration tests. Not exposed on the public controller. `into` is the
   * project it lands in, or its place in a temporary instance; a place holds
   * one block, so the one already there is given back as `reused`.
   */
  async installBuildingBlock(
    slug: string,
    clusterId: string,
    userId?: string,
    userEmail?: string,
    into?: string | null | InstancePlace,
    options?: Record<string, boolean>,
    allowMasterPlacement = false,
  ): Promise<{
    install: CatalogInstallEntity;
    operation: InfrastructureOperationEntity | null;
    reused: boolean;
  }> {
    const place = typeof into === 'object' ? (into ?? undefined) : undefined;
    const projectId = typeof into === 'string' ? into : null;
    const definition = await this.definitionRepo.findActiveBySlug(slug);
    if (!definition) {
      throw new BadRequestException(
        `Building block "${slug}" not found or inactive`,
      );
    }
    if (definition.appType !== CatalogAppType.BUILDING_BLOCK) {
      throw new BadRequestException(
        `Catalog app "${slug}" is not a building block (appType=${definition.appType})`,
      );
    }
    this.assertInstanceTakes(definition, place);
    const standing =
      place &&
      (await standingBlock(
        {
          installs: this.installRepo,
          definitions: this.definitionRepo,
          applications: this.applicationsRepo,
        },
        place,
        slug,
        // What it depends on may have worked: it stays for the next one.
        (id) => this.uninstall(id, userId, { services: [] }),
        this.removalWait,
      ));
    if (standing) {
      const operation = standing.operationId
        ? await this.operationRepo.findOne({
            where: { id: standing.operationId },
          })
        : null;
      return { install: standing, operation, reused: true };
    }

    const install = await this.installRepo.create({
      catalogAppDefinitionId: definition.id,
      clusterId,
      // A block is read through Secrets, which only resolve inside one
      // namespace: it lands in the project of the application that needs it.
      projectId,
      userId,
      userEmail,
      status: CatalogInstallStatus.PENDING,
      displayName: definition.name,
      ...(await this.placedAs(
        definition.slug,
        { clusterId, projectId },
        place,
      )),
      skipEndpoint: true,
      allowMasterPlacement,
      options: resolveInstallOptions(definition.manifest.spec, options),
      userInputs: {},
      envOverrides: {},
      dependencyChoices: [],
      applicationIds: [],
    });

    const operationSteps = this.getInstallOperationSteps();
    const operation = this.operationRepo.create({
      operationType: OperationType.INSTALL_CATALOG_APP,
      status: OperationStatus.PENDING,
      resourceType: 'catalog-install',
      resourceName: install.displayName,
      resourceId: install.id,
      userId,
      totalSteps: operationSteps.length,
      currentStepIndex: 0,
      currentStepProgress: 0,
      metadata: {
        installId: install.id,
        installSlug: install.slug,
        catalogAppSlug: definition.slug,
        catalogAppVersion: definition.version,
        clusterId,
        operationSteps,
        buildingBlock: true,
      },
    });
    const savedOperation = await this.operationRepo.save(operation);

    await this.installRepo.update(install.id, {
      operationId: savedOperation.id,
    });
    install.operationId = savedOperation.id;

    const jobData: CatalogInstallJobData = {
      installId: install.id,
      operationId: savedOperation.id,
    };
    await this.installQueue.add(CATALOG_INSTALL_JOB, jobData, {
      attempts: 1,
      timeout: INSTALL_JOB_TIMEOUT_MS,
    });

    this.logger.log(
      `Queued building-block install: ${definition.slug}@${definition.version} → install ${install.id}`,
    );

    return { install, operation: savedOperation, reused: false };
  }

  /** The slug of a new install and, inside a temporary instance, what puts it there. */
  private async placedAs(
    definitionSlug: string,
    { clusterId, projectId }: { clusterId: string; projectId?: string | null },
    place?: InstancePlace,
  ): Promise<Partial<CatalogInstallEntity>> {
    if (!place) return { slug: `${definitionSlug}-${this.randomSuffix()}` };
    if (!this.projects) throw new Error('Installs have no projects to land in');
    const { project, instance } = await this.projects.placementFor({
      stackInstanceId: place.stackInstanceId,
      projectId,
      clusterId,
    });
    return {
      ...place,
      projectId: project.id,
      slug: instanceSlug(place.componentName, instance.code),
    };
  }

  /**
   * Uninstall by the application id (what callers see in app listings) rather than
   * the internal install id: resolves the catalog install that owns the app on its
   * cluster, then delegates to {@link uninstall}.
   */
  /**
   * Resolve the catalog install that owns an application id on its cluster, or null
   * when the app was not created by a catalog install (a custom/source app). Lets
   * callers route removal to uninstall (whole install) vs delete (single app).
   */
  async findInstallByApplicationId(
    applicationId: string,
    clusterId: string,
  ): Promise<CatalogInstallEntity | null> {
    const installs = await this.installRepo.listByCluster(clusterId);
    return (
      installs.find((i) => i.applicationIds?.includes(applicationId)) ?? null
    );
  }

  /** Of the candidate hostnames, those that are a catalog install's resolved fqdn. */
  async existingResolvedFqdns(hosts: string[]): Promise<string[]> {
    return this.installRepo.existingResolvedFqdns(hosts);
  }

  /**
   * Refuse the install when the cluster cannot fit the sum of all its components'
   * CPU/memory requests (within the 10% safety margin). Same check the dashboard
   * deploy wizard runs before enabling the button — applied server-side so every
   * surface (HTTP, install-from-yaml, MCP/agent) honours it.
   */
  /**
   * The cluster footprint an install will request: the sum, across every
   * component the install will create, of CPU (requests — compressible, so gate
   * on the scheduling floor) and memory (limits, falling back to requests —
   * incompressible, so gate on the peak). Option-gated components are filtered
   * by `options`. resourceOverrides are folded in only for non-composed apps,
   * because composed components always deploy at manifest defaults
   * (buildComponentCreateDto ignores overrides) — counting a scaled-down
   * override here would let an install pass the gate then deploy bigger.
   *
   * Single source of truth shared by the install capacity gate and the
   * capacity-preview endpoint the dashboard renders, so they can never drift.
   */
  computeInstallFootprint(
    manifest: CatalogManifest,
    options: Record<string, boolean>,
    resourceOverrides?: ResourceOverridesDto,
  ): { cpu: number; memory: number } {
    const overrides =
      manifest.spec.type === CatalogAppType.COMPOSED
        ? undefined
        : resourceOverrides;

    let totalCpu = 0;
    let totalMemory = 0;
    for (const c of installComponents(manifest, options)) {
      const own = c.fixed ? undefined : overrides;
      const cpuRequest = own?.cpu?.request ?? c.resources?.requests?.cpu;
      const memoryLimit = own?.memory?.limit ?? c.resources?.limits?.memory;
      const memoryRequest =
        own?.memory?.request ?? c.resources?.requests?.memory;
      const memory = memoryLimit ?? memoryRequest;
      const replicas = own?.replicas ?? c.replicas;
      totalCpu += parseCpuMillicores(cpuRequest) * replicas;
      totalMemory += parseMemoryMB(memory) * replicas;
    }
    return { cpu: totalCpu, memory: totalMemory };
  }

  /**
   * Run the capacity gate without committing to an install. The dashboard deploy
   * wizard calls this with the same options + overrides it will install with and
   * renders required/available/canDeploy — so the preview shares
   * computeInstallFootprint with assertClusterHasCapacity and cannot drift.
   */
  async previewCapacity(
    definition: CatalogAppDefinitionEntity,
    dto: CatalogCapacityPreviewDto,
  ): Promise<ResourceAvailabilityResponseDto> {
    const { cpu, memory } = this.computeInstallFootprint(
      definition.manifest,
      dto.options ?? {},
      dto.resourceOverrides,
    );
    return this.clustersService.checkResourceAvailability(
      dto.clusterId,
      cpu,
      memory,
      1,
    );
  }

  private async assertClusterHasCapacity(
    definition: CatalogAppDefinitionEntity,
    dto: InstallCatalogAppDto,
    stackInstanceId?: string,
  ): Promise<void> {
    // The user explicitly accepted the risk (peak memory may OOM-kill or
    // throttle the pods) — skip the gate entirely.
    if (dto.force) return;

    const { cpu: totalCpu, memory: totalMemory } = this.computeInstallFootprint(
      definition.manifest,
      dto.options ?? {},
      dto.resourceOverrides,
    );
    if (totalCpu === 0 && totalMemory === 0) return;

    const check = await this.clustersService.checkResourceAvailability(
      dto.clusterId,
      totalCpu,
      totalMemory,
      1,
      ...(stackInstanceId ? ([null, stackInstanceId] as const) : []),
    );
    if (!check.canDeploy) {
      const needs = `it needs about ${totalCpu}m CPU and up to ${totalMemory}Mi memory at peak`;
      const free = `only ${check.available.cpu} CPU and ${check.available.memory} memory are free (a 10% safety margin is kept)`;
      const placement = check.placement;
      // Nothing to say where it would run: what is missing is there, and held.
      if (check.heldForInstances && !placement) {
        throw new ClusterCapacityError(
          `${definition.name} cannot be installed now: ${needs}, and ${free}. ${check.reasonMessage}`,
          definition.name,
        );
      }
      const why = placement?.why ? ` ${placement.why}` : '';
      const because =
        placement && placement.verdict !== 'unknown'
          ? ` ${placement.sentence}${why}`
          : '';
      throw new ClusterCapacityError(
        `Not enough capacity on the cluster to install ${definition.name}: ${needs}, but ${free}.${because} Free up resources (remove unused apps) or add capacity to the cluster, then try again.`,
        definition.name,
      );
    }
  }

  async uninstallByApplicationId(
    applicationId: string,
    clusterId: string,
    userId?: string,
  ): Promise<{
    install: CatalogInstallEntity;
    operation: InfrastructureOperationEntity;
  }> {
    const match = await this.findInstallByApplicationId(
      applicationId,
      clusterId,
    );
    if (!match) {
      throw new BadRequestException(
        `Application ${applicationId} is not a catalog install — use the delete action instead.`,
      );
    }
    return this.uninstall(match.id, userId);
  }

  /**
   * `services` are the installs the caller was shown as going with this one:
   * anything else that would go now is left.
   */
  async uninstall(
    installId: string,
    userId?: string,
    shown: { services?: string[] } = {},
  ): Promise<{
    install: CatalogInstallEntity;
    operation: InfrastructureOperationEntity;
  }> {
    const install = await this.installRepo.findById(installId);
    if (!install) {
      throw new BadRequestException(`Install ${installId} not found`);
    }

    if (install.status === CatalogInstallStatus.UNINSTALLING) {
      return this.resumeUninstall(install, userId, shown);
    }

    const operation = await this.createUninstall(install, userId, shown);
    if (!(await this.installRepo.beginUninstall(install.id, operation.id))) {
      await this.operationRepo.delete(operation.id);
      const current = await this.installRepo.findById(installId);
      if (!current) {
        throw new BadRequestException(`Install ${installId} not found`);
      }
      return this.resumeUninstall(current, userId, shown);
    }
    install.status = CatalogInstallStatus.UNINSTALLING;
    install.operationId = operation.id;
    await this.queueUninstall(install.id, operation);
    return { install, operation };
  }

  /** Whether an uninstall is going on by itself, so asking again changes nothing. */
  async isUnderway(install: CatalogInstallEntity): Promise<boolean> {
    const last = await this.lastUninstall(install);
    return !!last && (resumesByItself(last) || removalCarried(last));
  }

  /**
   * The uninstall already open for an install, put back to work if nothing
   * carries it any more. Asked by a second request and by the periodic check.
   * One an earlier version started goes on only when a person asks again, as a
   * new uninstall.
   */
  async resumeUninstall(
    install: CatalogInstallEntity,
    userId?: string,
    options: { periodic?: boolean; services?: string[] } = {},
  ): Promise<{
    install: CatalogInstallEntity;
    operation: InfrastructureOperationEntity | null;
  }> {
    const last = await this.lastUninstall(install);
    const open = !!last && isOpen(last);
    if (open && removalCarried(last)) return { install, operation: last };
    if (options.periodic && !resumesByItself(last)) {
      return { install, operation: null };
    }

    let operation = last;
    if (!resumesByItself(last) || !open) {
      operation = await this.createUninstall(
        install,
        userId ?? install.userId,
        options,
        resumesByItself(last) ? last : null,
      );
      const swapped = await this.installRepo.reopenUninstall(
        install.id,
        install.operationId ?? null,
        operation.id,
      );
      if (!swapped) {
        await this.operationRepo.delete(operation.id);
        const current = await this.installRepo.findById(install.id);
        return {
          install: current ?? install,
          operation: await this.operationRepo.findOne({
            where: { id: current?.operationId ?? install.operationId },
          }),
        };
      }
      install.operationId = operation.id;
      if (open) await this.closeStopped(last);
    }
    await this.queueUninstall(install.id, operation, options.periodic);
    this.logger.log(
      `Uninstall of ${install.id} put back to work, op=${operation.id}`,
    );
    return { install, operation };
  }

  /** Says what became of an uninstall no version of Flui is carrying on. */
  async settleStoppedUninstall(install: CatalogInstallEntity): Promise<void> {
    const last = await this.lastUninstall(install);
    if (resumesByItself(last) || (last && removalCarried(last))) return;
    if (last && isOpen(last)) {
      const jobs = await this.installQueue.getJobs([
        'waiting',
        'active',
        'delayed',
        'paused',
      ]);
      if (jobs.some((job) => job?.data?.operationId === last.id)) return;
      await this.closeStopped(last);
    }
    if (install.errorMessage !== STOPPED_REMOVAL_MESSAGE) {
      await this.installRepo.update(install.id, {
        errorMessage: STOPPED_REMOVAL_MESSAGE,
      });
    }
  }

  private async closeStopped(
    operation: InfrastructureOperationEntity,
  ): Promise<void> {
    await this.operationRepo.update(operation.id, {
      status: OperationStatus.FAILED,
      errorMessage: STOPPED_REMOVAL_MESSAGE,
      completedAt: new Date(),
    });
  }

  private async lastUninstall(
    install: CatalogInstallEntity,
  ): Promise<InfrastructureOperationEntity | null> {
    if (!install.operationId) return null;
    const last = await this.operationRepo.findOne({
      where: { id: install.operationId },
    });
    return last?.operationType === OperationType.UNINSTALL_CATALOG_APP
      ? last
      : null;
  }

  /** `sameAs` is an uninstall already confirmed: this one takes what that one took. */
  private async createUninstall(
    install: CatalogInstallEntity,
    userId: string | undefined,
    shown: { services?: string[] } = {},
    sameAs: InfrastructureOperationEntity | null = null,
  ): Promise<InfrastructureOperationEntity> {
    const operationSteps = this.getUninstallOperationSteps();
    const attachedServices = sameAs
      ? (sameAs.metadata?.attachedServices ?? [])
      : limitedTo(
          await this.blockUsage.dependenciesOf(install),
          shown.services,
        );
    return this.operationRepo.save(
      this.operationRepo.create({
        operationType: OperationType.UNINSTALL_CATALOG_APP,
        status: OperationStatus.PENDING,
        resourceType: 'catalog-install',
        resourceName: install.displayName,
        resourceId: install.id,
        userId,
        totalSteps: operationSteps.length,
        currentStepIndex: 0,
        currentStepProgress: 0,
        metadata: {
          installId: install.id,
          operationSteps,
          ...RESUMES,
          attachedServices,
        },
      }),
    );
  }

  private async queueUninstall(
    installId: string,
    operation: InfrastructureOperationEntity,
    periodic = false,
  ): Promise<void> {
    const jobData: CatalogUninstallJobData = {
      installId,
      operationId: operation.id,
      ...(periodic ? { pass: RESUMED_FROM_PASS } : {}),
    };
    // The write marks the operation as carried from now on.
    await this.operationRepo.update(operation.id, { updatedAt: new Date() });
    await this.installQueue.add(CATALOG_UNINSTALL_JOB, jobData, {
      ...UNINSTALL_JOB_OPTIONS,
      ...(periodic ? { jobId: `resume-${operation.id}` } : {}),
    });
  }

  /**
   * Connect (or switch) a client install to a running building block. Idempotent:
   *   - first call on a parked client (replicas=0) → resolves linked env,
   *     persists on the application, scales replicas to 1; K8s schedules the
   *     pod with the new env on the next reconcile
   *   - subsequent calls → rewrites the linked env entries and rolling-restarts
   *     the pod so it picks up the new secretKeyRef
   *
   * Credentials never flow through this API. Only the target install id is
   * passed in; secrets stay in the BB's K8s Secret and reach the client pod
   * via secretKeyRef.
   */
  async connect(
    installId: string,
    targetInstallId: string,
    userId?: string,
  ): Promise<CatalogInstallEntity> {
    const install = await this.installRepo.findById(installId);
    if (!install) {
      throw new NotFoundException(`Install ${installId} not found`);
    }
    if (userId && install.userId && install.userId !== userId) {
      throw new ForbiddenException(
        `Install ${installId} is owned by another user`,
      );
    }

    const definition = await this.definitionRepo.findById(
      install.catalogAppDefinitionId,
    );
    if (!definition) {
      throw new BadRequestException(
        `Catalog definition ${install.catalogAppDefinitionId} not found`,
      );
    }

    const manifest = definition.manifest;
    if (manifest.spec.type !== CatalogAppType.STANDALONE) {
      throw new BadRequestException(
        `Connect is only valid for standalone catalog apps (got ${manifest.spec.type})`,
      );
    }
    const spec = manifest.spec;
    if (!spec.linkedBuildingBlocks?.length) {
      throw new BadRequestException(
        `Catalog app "${definition.slug}" does not declare spec.linkedBuildingBlocks — connect is not applicable`,
      );
    }

    if (!install.applicationIds?.length) {
      throw new BadRequestException(
        `Install ${installId} has no application yet (still installing?)`,
      );
    }

    const linkedEnv = await this.linkingService.resolveLinkedEnv(
      install,
      targetInstallId,
      spec.linkedBuildingBlocks,
    );

    const application = await this.applicationsRepo.findById(
      install.applicationIds[0],
    );
    if (!application) {
      throw new BadRequestException(
        `Application ${install.applicationIds[0]} not found`,
      );
    }

    const linkedNames = new Set(
      spec.linkedBuildingBlocks.flatMap((l) => l.envMapping.map((m) => m.name)),
    );
    const preserved = (application.env ?? []).filter(
      (e) => !linkedNames.has(e.name),
    );
    const nextEnv = [...preserved, ...linkedEnv];

    // Source of truth for "which BB am I connected to" is the application's
    // env (the externalSecretRef names the BB's Secret). No mirror on the
    // install row → no drift possible. GET /installs/:id resolves the
    // current target on read via CatalogService.resolveConnectedInstallId.
    await this.applicationsRepo.update(application.id, { env: nextEnv });

    // Full redeploy — not just a pod restart. A plain rolling restart via
    // annotation only recreates the pod from the EXISTING Deployment, which
    // still carries the old env. We need to regenerate ConfigMap/Secret/
    // Deployment manifests from the freshly updated ApplicationEntity.env
    // (which now holds the linked PGHOST/PGPORT/... and the externalSecretRef
    // for PGPASSWORD) and reapply them. triggerDeployWithImage does exactly
    // this and waits for readiness.
    const imageRef = application.imageRef ?? '';
    if (!imageRef) {
      throw new BadRequestException(
        `Application ${application.slug} has no imageRef; cannot redeploy`,
      );
    }
    try {
      await this.deployService.triggerDeployWithImage(
        application.id,
        imageRef,
        userId,
      );
    } catch (err) {
      this.logger.warn(
        `Redeploy of ${application.slug} after connect failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    this.logger.log(
      `Connected install ${install.slug} → target ${targetInstallId} (triggered redeploy of ${application.slug})`,
    );

    const refreshed = await this.installRepo.findById(install.id);
    return refreshed ?? install;
  }

  /**
   * Disconnect a client install from its linked building block. Removes the
   * env entries listed in spec.linkedBuildingBlock.envMapping from the
   * application and triggers a redeploy so the pod restarts without a
   * DATABASE_URL. The client's startCommand wrapper detects the missing
   * PGHOST and runs pgweb in its native "no connection" mode — pod stays
   * 1/1 Ready, no crash-loop.
   *
   * Idempotent: "connected" is derived from the application env (presence
   * of any externalSecretRef). If no linked env is there, disconnect is a
   * no-op.
   */
  async disconnect(
    installId: string,
    userId?: string,
  ): Promise<CatalogInstallEntity> {
    const install = await this.installRepo.findById(installId);
    if (!install) {
      throw new NotFoundException(`Install ${installId} not found`);
    }
    if (userId && install.userId && install.userId !== userId) {
      throw new ForbiddenException(
        `Install ${installId} is owned by another user`,
      );
    }

    const definition = await this.definitionRepo.findById(
      install.catalogAppDefinitionId,
    );
    if (!definition) {
      throw new BadRequestException(
        `Catalog definition ${install.catalogAppDefinitionId} not found`,
      );
    }
    const manifest = definition.manifest;
    if (manifest.spec.type !== CatalogAppType.STANDALONE) {
      throw new BadRequestException(
        `Disconnect is only valid for standalone catalog apps (got ${manifest.spec.type})`,
      );
    }
    const spec = manifest.spec;
    if (!spec.linkedBuildingBlocks?.length) {
      throw new BadRequestException(
        `Catalog app "${definition.slug}" does not declare spec.linkedBuildingBlocks — disconnect is not applicable`,
      );
    }

    if (!install.applicationIds?.length) {
      throw new BadRequestException(`Install ${installId} has no application`);
    }
    const application = await this.applicationsRepo.findById(
      install.applicationIds[0],
    );
    if (!application) {
      throw new BadRequestException(
        `Application ${install.applicationIds[0]} not found`,
      );
    }

    const linkedNames = new Set(
      spec.linkedBuildingBlocks.flatMap((l) => l.envMapping.map((m) => m.name)),
    );
    const currentEnv = application.env ?? [];
    const hadLinkedEnv = currentEnv.some((e) => linkedNames.has(e.name));
    if (!hadLinkedEnv) {
      // Already disconnected (or never connected) — nothing to do.
      return install;
    }
    const nextEnv = currentEnv.filter((e) => !linkedNames.has(e.name));

    await this.applicationsRepo.update(application.id, { env: nextEnv });

    const imageRef = application.imageRef ?? '';
    if (!imageRef) {
      throw new BadRequestException(
        `Application ${application.slug} has no imageRef; cannot redeploy`,
      );
    }
    try {
      await this.deployService.triggerDeployWithImage(
        application.id,
        imageRef,
        userId,
      );
    } catch (err) {
      this.logger.warn(
        `Redeploy of ${application.slug} after disconnect failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    this.logger.log(
      `Disconnected install ${install.slug} (triggered redeploy of ${application.slug})`,
    );

    return install;
  }

  /** An option is a switch: "false" as a string must not quietly read as the default. */
  private validateOptions(
    definition: CatalogAppDefinitionEntity,
    dto: InstallCatalogAppDto,
  ): void {
    const declared = declaredOptions(definition.manifest.spec).map(
      (o) => o.key,
    );
    const unknown = Object.keys(dto.options ?? {}).filter(
      (key) => !declared.includes(key),
    );
    if (unknown.length) {
      throw new BadRequestException(
        declared.length
          ? `${definition.slug} has no install option ${unknown.join(', ')}; its options are ${declared.join(', ')}`
          : `${definition.slug} takes no install options, but ${unknown.join(', ')} was given`,
      );
    }
    const wrong = Object.entries(dto.options ?? {})
      .filter(([, value]) => typeof value !== 'boolean')
      .map(([key]) => key);
    if (wrong.length) {
      throw new BadRequestException(
        `Install options are true or false: ${wrong.join(', ')}`,
      );
    }
  }

  private validateUserInputs(
    definition: CatalogAppDefinitionEntity,
    dto: InstallCatalogAppDto,
  ): void {
    const spec = definition.manifest.spec;
    const envVars =
      spec.type === CatalogAppType.COMPOSED
        ? spec.components
            .filter(
              (c) =>
                !c.when?.option || isOptionOn(spec, dto.options, c.when.option),
            )
            .flatMap((c) => c.env ?? [])
        : (spec.env ?? []);

    const errors: string[] = [];
    for (const envVar of envVars) {
      const valueFrom = envVar.valueFrom;
      if (!valueFrom || !('userInput' in valueFrom)) continue;
      errors.push(
        ...this.userInputErrors(
          definition.slug,
          envVar.name,
          valueFrom.userInput,
          dto.userInputs?.[envVar.name],
        ),
      );
    }

    if (errors.length) {
      throw new BadRequestException({
        message: `Some inputs this app needs are missing or invalid — ${errors.join('; ')}`,
        errors,
      });
    }
  }

  private userInputErrors(
    slug: string,
    name: string,
    prompt: CatalogUserInputPrompt,
    provided: string | undefined,
  ): string[] {
    const effective = provided ?? prompt.default;
    const named = prompt.label ? `${prompt.label} (${name})` : name;
    if (effective === undefined || effective === '') {
      return [`${named}: required`];
    }

    const errors: string[] = [];
    if (prompt.minLength !== undefined && effective.length < prompt.minLength) {
      errors.push(`${named}: must be at least ${prompt.minLength} characters`);
    }
    if (prompt.maxLength !== undefined && effective.length > prompt.maxLength) {
      errors.push(`${named}: must be at most ${prompt.maxLength} characters`);
    }
    if (
      prompt.pattern &&
      !this.matchesUserInputPattern(slug, name, prompt.pattern, effective)
    ) {
      const description =
        prompt.patternDescription ?? `does not match ${prompt.pattern}`;
      errors.push(`${named}: ${description}`);
    }
    return errors;
  }

  /** An invalid regex in a manifest skips the check instead of failing the install. */
  private matchesUserInputPattern(
    slug: string,
    name: string,
    pattern: string,
    value: string,
  ): boolean {
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch {
      this.logger.warn(
        `Invalid regex in manifest for ${slug}/${name}: "${pattern}" — skipping pattern check`,
      );
      return true;
    }
    return re.test(value);
  }

  private validateDependencyChoices(
    definition: CatalogAppDefinitionEntity,
    dto: InstallCatalogAppDto,
  ): void {
    const spec = definition.manifest.spec;
    if (
      spec.type !== CatalogAppType.STANDALONE &&
      spec.type !== CatalogAppType.BUILDING_BLOCK
    )
      return;
    const deps = spec.dependencies ?? [];
    if (!deps.length) return;

    const choices = dto.dependencyChoices ?? [];
    const errors: string[] = [];
    const aliases = new Set<string>();
    for (const dep of deps) {
      aliases.add(dep.as);
      const choice = choices.find((c) => c.alias === dep.as);
      if (!choice) {
        if (dep.required !== false) {
          errors.push(
            `dependency "${dep.as}" (ref=${dep.ref}) requires a dependencyChoice`,
          );
        }
        continue;
      }
      if (choice.mode === 'REUSE_EXISTING' && !choice.existingApplicationId) {
        errors.push(
          `dependencyChoice for "${dep.as}" has mode=REUSE_EXISTING but no existingApplicationId`,
        );
      }
    }
    for (const choice of choices) {
      if (!aliases.has(choice.alias)) {
        errors.push(
          `dependencyChoice alias "${choice.alias}" does not match any spec.dependencies[].as`,
        );
      }
    }
    if (errors.length) {
      throw new BadRequestException({
        message: 'Dependency choice validation failed',
        errors,
      });
    }
  }

  private randomSuffix(): string {
    return randomBytes(3).toString('hex');
  }

  private getInstallOperationSteps(): OperationStepConfig[] {
    return [
      {
        step: OperationStep.CATALOG_INSTALL_INIT,
        description: 'Initializing install',
        weight: 5,
      },
      {
        step: OperationStep.CATALOG_INSTALL_RESOLVE_DEPS,
        description: 'Resolving dependencies',
        weight: 5,
      },
      {
        step: OperationStep.CATALOG_INSTALL_GENERATE_SECRETS,
        description: 'Generating secrets',
        weight: 5,
      },
      {
        step: OperationStep.CATALOG_INSTALL_RESOLVE_TEMPLATES,
        description: 'Resolving templates',
        weight: 10,
      },
      {
        step: OperationStep.CATALOG_INSTALL_CREATE_APPLICATIONS,
        description: 'Creating applications',
        weight: 10,
      },
      {
        step: OperationStep.CATALOG_INSTALL_DEPLOY_COMPONENTS,
        description: 'Deploying components',
        weight: 55,
      },
      {
        step: OperationStep.CATALOG_INSTALL_CREATE_ENDPOINTS,
        description: 'Provisioning endpoints',
        weight: 5,
      },
      {
        step: OperationStep.CATALOG_INSTALL_FINALIZE,
        description: 'Finalizing',
        weight: 5,
      },
    ];
  }

  private getUninstallOperationSteps(): OperationStepConfig[] {
    return [
      {
        step: OperationStep.CATALOG_UNINSTALL_INIT,
        description: 'Initializing uninstall',
        weight: 10,
      },
      {
        step: OperationStep.CATALOG_UNINSTALL_DELETE_APPS,
        description: 'Removing applications',
        weight: 80,
      },
      {
        step: OperationStep.CATALOG_UNINSTALL_FINALIZE,
        description: 'Finalizing',
        weight: 10,
      },
    ];
  }
}
