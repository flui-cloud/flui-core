import { restoredManifest } from '../utils/restored-manifest.util';
import { stepApplies, stepNeeds } from '../utils/post-install-steps';
import {
  DidNotStartError,
  LastStepFailedError,
  mayBeMissing,
  splitAtAddress,
  stoppedBy,
  whyStepFailed,
  withSteps,
} from '../utils/last-steps';
import { overrideKubeconfigServer } from '../../../common/k8s/kubeconfig-server-override';
import { Processor, Process } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import { Job } from 'bull';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { ApplicationService } from '../../applications/services/application.service';
import { ApplicationDeployService } from '../../applications/services/application-deploy.service';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { isLeaving } from '../../applications/services/release-gate.core';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import type { StackMember } from '../../applications/utils/guest-area-fit';
import { DeployConfigService } from '../../applications/services/deploy-config.service';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';

import { mapCatalogCategoryToKind } from '../utils/category-to-kind';
import { ApplicationExposure } from '../../applications/enums/application-exposure.enum';
import { CreateApplicationDto } from '../../applications/dto/create-application.dto';
import {
  ApplicationScaling,
  ApplicationHealthProbe,
} from '../../applications/interfaces/source-config.interface';
import { AppEndpointService } from '../../dns/services/app-endpoint.service';
import { AppEndpointReconciliationService } from '../../dns/services/app-endpoint-reconciliation.service';
import { ClusterDnsZoneService } from '../../dns/services/cluster-dns-zone.service';
import { CertChallenge } from '../../dns/enums/cert-challenge.enum';
import { HostnameMode } from '../../dns/enums/hostname-mode.enum';
import { CertificateProvider } from '../../providers/enums/certificate-provider.enum';
import {
  CatalogCompanion,
  CatalogCompanions,
  CatalogAuth,
  CatalogDomainSpec,
  CatalogSpec,
  CatalogSpecStandalone,
  CatalogSpecBuildingBlock,
  CatalogSpecComposed,
  CatalogComponent,
  CatalogConfigFile,
  CatalogPostInstallStep,
  CatalogEnvVar,
  CatalogHealthcheck,
  CatalogImageSource,
  CatalogResources,
  CatalogScaling,
  CatalogVolume,
} from '../interfaces/catalog-manifest.interface';
import {
  CompanionsSpec,
  SidecarSpec,
} from '../../applications/services/application-manifest-generator.service';
import {
  mariadbShipperImage,
  shipperPullPolicy,
} from '../../backups/utils/mariadb-shipper-image';
import { buildImageRef, imageAlreadyChosen } from '../utils/image-ref.util';
import { CatalogAppDefinitionRepository } from '../repositories/catalog-app-definition.repository';
import { CatalogInstallRepository } from '../repositories/catalog-install.repository';
import { removeOidcClient } from '../utils/oidc-client-removal.util';
import { CatalogInstallEntity } from '../entities/catalog-install.entity';
import { CatalogAppDefinitionEntity } from '../entities/catalog-app-definition.entity';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import { catalogExposure } from '../utils/catalog-exposure.util';
import {
  TemplateContext,
  TemplateComponentContext,
} from '../interfaces/template-context.interface';
import { CatalogTemplateResolverService } from '../services/catalog-template-resolver.service';
import { CatalogSecretGeneratorService } from '../services/catalog-secret-generator.service';
import { BlockConnectionUrlService } from '../services/block-connection-url.service';
import {
  IDENTITY_PROJECT,
  IdentityPoolResolver,
} from '../../app-identity/services/identity-pool.resolver';
import { StackMembershipService } from '../../stacks/services/stack-membership.service';
import { DbPoolerService } from '../services/db-pooler.service';
import { CatalogUninstallService } from '../services/catalog-uninstall.service';
import { isOptionOn, poolerChoice } from '../utils/catalog-options.util';
import {
  DEFAULT_CERTIFICATE_DAYS,
  DEFAULT_KEY_BITS,
  isBcrypt,
  isCertificate,
  isGeneratedKey,
} from '../utils/catalog-key-material';
import { CatalogDependencyResolverService } from '../services/catalog-dependency-resolver.service';
import {
  CATALOG_INSTALL_QUEUE,
  CATALOG_INSTALL_JOB,
  CATALOG_UNINSTALL_JOB,
  EARLIER_UNINSTALL_JOB,
  CatalogInstallJobData,
  CatalogUninstallJobData,
} from '../services/catalog-installer.service';
import {
  ProjectPlacement,
  ProjectsService,
} from '../../projects/projects.service';
import { SandboxTenantEntity } from '../../sandbox/entities/sandbox-tenant.entity';
import {
  OidcProviderAdminClient,
  resolveProviderHost,
} from '../../oidc/services/oidc-provider-admin.service';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { stripTrailingSlashes } from '../../../common/utils/url.util';
import { randomInt, randomUUID } from 'node:crypto';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { EndpointModeResolverService } from '../../dns/services/endpoint-mode-resolver.service';
import { TenancySubdomainService } from '../../dns/services/tenancy-subdomain.service';
import { SandboxSubdomainService } from '../../dns/services/sandbox-subdomain.service';
import {
  instanceSlug,
  partOf,
  placeOf,
} from '../../stacks/core/stack-instance-names.core';
import { extraServicePorts } from '../utils/catalog-ports.util';

const COMPONENT_ENV_REF = /\{\{\s*components\.([^.]+)\.env\.([^.}\s]+)\s*\}\}/g;

/**
 * A value built from a sibling's secret is a secret too: a password generated
 * for the database is no less a password once the web component reads it.
 */
export function readsComponentSecret(
  template: string,
  secretEnvByComponent: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  for (const [, component, name] of template.matchAll(COMPONENT_ENV_REF)) {
    if (secretEnvByComponent.get(component)?.has(name)) return true;
  }
  return false;
}

interface ResolvedEnv {
  name: string;
  value: string;
  secret: boolean;
  externalSecretRef?: { secretName: string; key: string };
}

interface OidcWireResult {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
}

/** Six lowercase base-36 characters, the suffix `ApplicationService` appends when it picks a slug itself. */
export function shortSlugSuffix(): string {
  return randomInt(36 ** 6)
    .toString(36)
    .padStart(6, '0');
}

function renderPlaceholders(
  template: string,
  lookup: (key: string) => string,
): string {
  let out = '';
  let from = 0;
  let open = template.indexOf('{{');
  while (open !== -1) {
    const close = template.indexOf('}', open + 2);
    if (close === -1) break;
    if (close > open + 2 && template[close + 1] === '}') {
      out +=
        template.slice(from, open) + lookup(template.slice(open + 2, close));
      from = close + 2;
      open = template.indexOf('{{', from);
    } else {
      open = template.indexOf('{{', close);
    }
  }
  return out + template.slice(from);
}

const LOST_DATABASE =
  'Flui lost its own database while it was installing this. Try again.';
/** Ten minutes in all. */
const WRITE_TRIES = 120;
const WRITE_AGAIN_MS = 5_000;

const NO_SIGN_IN_SERVICE =
  'This Flui has no sign-in service that answers. Without one, install the app again with its own password.';

/** About a minute and a half in all: an app that just started may not take commands yet. */
const STEP_PAUSES_MS = [5_000, 10_000, 15_000, 30_000, 30_000];

const REMOVED_MEANWHILE =
  'This app was removed before its install finished. What was already set up is being removed too.';

@Processor(CATALOG_INSTALL_QUEUE)
export class CatalogInstallProcessor {
  private readonly logger = new Logger(CatalogInstallProcessor.name);

  constructor(
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operationRepo: Repository<InfrastructureOperationEntity>,
    private readonly definitionRepo: CatalogAppDefinitionRepository,
    private readonly installRepo: CatalogInstallRepository,
    private readonly applicationService: ApplicationService,
    private readonly applicationRepo: ApplicationsRepository,
    private readonly deployService: ApplicationDeployService,
    private readonly appEndpointService: AppEndpointService,
    private readonly appEndpointReconciliationService: AppEndpointReconciliationService,
    private readonly clusterDnsZoneService: ClusterDnsZoneService,
    private readonly templateResolver: CatalogTemplateResolverService,
    private readonly secretGenerator: CatalogSecretGeneratorService,
    private readonly deployConfig: DeployConfigService,
    private readonly dependencyResolver: CatalogDependencyResolverService,
    private readonly blockConnectionUrl: BlockConnectionUrlService,
    private readonly oidcProvider: OidcProviderAdminClient,
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    private readonly kubernetesService: KubernetesService,
    private readonly encryptionService: EncryptionService,
    private readonly endpointModeResolver: EndpointModeResolverService,
    private readonly tenancySubdomains: TenancySubdomainService,
    private readonly sandboxSubdomains: SandboxSubdomainService,
    @InjectRepository(SandboxTenantEntity)
    private readonly sandboxTenants: Repository<SandboxTenantEntity>,
    private readonly projects: ProjectsService,
    private readonly poolers: DbPoolerService,
    private readonly uninstalls: CatalogUninstallService,
    private readonly identityPools?: IdentityPoolResolver,
    private readonly stacks?: StackMembershipService,
  ) {}

  /** The applications are there and run either way: failing to group them is no reason to fail. */
  private async joinStackOf(install: CatalogInstallEntity): Promise<void> {
    if (!install.stackId) return;
    await this.stacks?.followInstall(install.id).catch((error: Error) => {
      this.logger.warn(
        `Install ${install.id}: its applications were not put in the stack: ${error.message}`,
      );
    });
  }

  /** The project, and so the namespace, every application of this install lands in. */
  private placementOf(
    install: CatalogInstallEntity,
  ): Promise<ProjectPlacement> {
    return this.projects.placementFor({
      projectId: install.projectId,
      userId: install.userId,
      ...(install.stackInstanceId && {
        stackInstanceId: install.stackInstanceId,
        clusterId: install.clusterId,
      }),
    });
  }

  /**
   * Whether this install's workloads may schedule on the control plane.
   *
   * `FLUI_ALLOW_MASTER` is an operator's decision about their own cluster —
   * usually a single-node one, where the master is the only machine there is. A
   * sandbox guest is not the operator: the request-time strip already clears
   * what they asked for, so letting the global flag OR it back would put a
   * stranger's workload on the node that runs Flui itself.
   */
  private async allowMasterPlacementFor(
    install: CatalogInstallEntity,
  ): Promise<boolean> {
    if (install.allowMasterPlacement) return true;
    if (process.env.FLUI_ALLOW_MASTER !== 'true') return false;

    if (!install.userId) return false;
    return !(await this.isTrialArea(install));
  }

  /** One filled from a backup needs what reads it, wherever it is. */
  private async isWithoutBackups(
    install: CatalogInstallEntity,
  ): Promise<boolean> {
    return !install.restored && (await this.isTrialArea(install));
  }

  private async isTrialArea(install: CatalogInstallEntity): Promise<boolean> {
    if (!install.userId) return false;
    return this.sandboxTenants.exists({
      where: { clusterId: install.clusterId, userId: install.userId },
    });
  }

  @Process({ name: CATALOG_INSTALL_JOB, concurrency: 5 })
  async handleInstall(job: Job<CatalogInstallJobData>): Promise<void> {
    const { installId, operationId } = job.data;
    this.logger.log(`Processing catalog install ${installId}`);
    let install: CatalogInstallEntity | null = null;

    try {
      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        0,
        OperationStep.CATALOG_INSTALL_INIT,
      );
      const wanted = await this.installRepo.updateStatus(
        installId,
        CatalogInstallStatus.INSTALLING,
      );
      if (!wanted) throw new Error(REMOVED_MEANWHILE);

      install = await this.installRepo.findById(installId);
      if (!install) {
        throw new Error(`Install ${installId} not found`);
      }
      const definition = await this.definitionRepo.findById(
        install.catalogAppDefinitionId,
      );
      if (!definition) {
        throw new Error(
          `Catalog definition ${install.catalogAppDefinitionId} not found`,
        );
      }

      const manifest = restoredManifest(
        definition.manifest,
        install.restored,
        install.envOverrides,
      );
      if (manifest.spec.type === CatalogAppType.COMPOSED) {
        await this.handleComposedInstall(
          install,
          definition,
          manifest.spec,
          operationId,
        );
        return;
      }
      const spec = manifest.spec;

      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        10,
        OperationStep.CATALOG_INSTALL_RESOLVE_DEPS,
      );

      const deps =
        spec.type === CatalogAppType.STANDALONE ||
        spec.type === CatalogAppType.BUILDING_BLOCK
          ? (spec.dependencies ?? [])
          : [];
      this.logger.log(
        `[deps-debug] install=${install.id} type=${spec.type} deps=${JSON.stringify(deps)} choices=${JSON.stringify(install.dependencyChoices)}`,
      );
      const placement = await this.placementOf(install);
      const alreadyCreated = await this.applicationRepo.findByCatalogInstall(
        install.id,
      );
      const depResolution =
        deps.length && !alreadyCreated[0]
          ? await this.dependencyResolver.resolveAll(
              deps,
              install.dependencyChoices ?? [],
              install.clusterId,
              install.userId,
              install.userEmail,
              {
                projectId: placement.project.id,
                allowMasterPlacement:
                  await this.allowMasterPlacementFor(install),
                onInstalled: (id) => this.recordDependency(install, id),
                place: placeOf(install),
              },
            )
          : {
              resolved: [],
              dedicatedInstallIds: [],
              secretKeysByAlias: {},
              secretNameByAlias: {},
            };
      this.logger.log(
        `[deps-debug] install=${install.id} resolved=${JSON.stringify(depResolution.resolved.map((r) => ({ alias: r.alias, host: r.host, port: r.port, envKeys: Object.keys(r.env) })))}`,
      );

      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        20,
        OperationStep.CATALOG_INSTALL_GENERATE_SECRETS,
      );

      const resolvedEnv = this.resolveEnv(spec.env, install);

      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        30,
        OperationStep.CATALOG_INSTALL_RESOLVE_TEMPLATES,
      );

      // The application's slug is the one its objects are named after, and a
      // template saying `{{app.slug}}` means them; chosen here, before the
      // templates resolve, so the two agree.
      const applicationSlug =
        alreadyCreated[0]?.slug ??
        (placement.instance
          ? install.slug
          : `${install.slug}-${shortSlugSuffix()}`);
      const ctx = this.buildTemplateContext(
        install,
        resolvedEnv,
        placement.namespace,
        applicationSlug,
      );
      ctx.deps = Object.fromEntries(
        depResolution.resolved.map((d) => [
          d.alias,
          { host: d.host, port: d.port, env: d.env },
        ]),
      );
      const finalEnv =
        deps.length && alreadyCreated[0]
          ? []
          : this.substituteEnvValuesWithDeps(
              spec.env,
              resolvedEnv,
              ctx,
              depResolution.secretKeysByAlias,
              depResolution.secretNameByAlias,
            );

      // NB: linking for clients (manifest with spec.linkedBuildingBlocks) is
      // never resolved at install-time anymore. Clients start parked
      // (replicas=0) and pick up env on the first POST /installs/:id/connect.
      ctx.env = Object.fromEntries(finalEnv.map((e) => [e.name, e.value]));

      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        40,
        OperationStep.CATALOG_INSTALL_CREATE_APPLICATIONS,
      );

      const dto = this.buildCreateApplicationDto(
        definition,
        install,
        spec,
        finalEnv,
        ctx,
        await this.allowMasterPlacementFor(install),
        await this.isWithoutBackups(install),
      );
      dto.projectId = placement.project.id;
      dto.slug = applicationSlug;
      await this.assertStillWanted(install.id);
      // Re-entrant, because this handler can be delivered twice: `attempts: 1`
      // stops a retry after an error, not a stalled job handed to the next
      // worker when this one dies — and a platform update restarts the API.
      // Measured: one install, one COMPLETED operation, two applications with a
      // pod and a volume each. The composed path below already guards this way.
      const application =
        alreadyCreated[0] ??
        (await this.applicationService.create(
          install.clusterId,
          dto,
          install.userId,
          placeOf(install),
        ));
      if (alreadyCreated[0]) {
        this.logger.log(
          `Install ${install.id}: idempotent re-entry, reusing ${application.name}`,
        );
      }

      // The name the person typed, carried onto the application: it was landing
      // on the install row and nowhere else, so the person and their agent held
      // two names for one thing. Written after the create and not into the DTO,
      // because the slug derives from `name` and the slug is already inside the
      // hostname, the Service, the Ingress and the certificate.
      if (install.displayName && application.name !== install.displayName) {
        await this.applicationRepo.update(application.id, {
          name: install.displayName,
        });
        application.name = install.displayName;
      }

      // Written once, here, from the install's own choice: the row is what
      // every later deploy renders the pooler from, never the install options.
      const pooler = alreadyCreated[0]
        ? null
        : poolerChoice(spec, install.options);
      if (pooler) {
        application.pooler = this.poolers.newSpec(pooler.mode);
        await this.applicationRepo.update(application.id, {
          pooler: application.pooler,
        });
      }

      // A datastore gets its connection URL now, as one more secret env, so the
      // Secret carries it the moment the Secret is first rendered. Written
      // before the deploy below on purpose: after it, adding the key would mean
      // rolling the database to hand it a variable it does not itself read.
      if (spec.type === CatalogAppType.BUILDING_BLOCK) {
        await this.blockConnectionUrl.ensureAtGeneration(
          application,
          (spec as CatalogSpecBuildingBlock).engine,
          spec.ports[0]?.internal,
        );
      }

      install.applicationIds = [application.id];
      await this.installRepo.update(install.id, {
        applicationIds: install.applicationIds,
      });
      await this.joinStackOf(install);
      await this.assertStillWanted(install.id);

      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        50,
        OperationStep.CATALOG_INSTALL_DEPLOY_COMPONENTS,
      );

      const imageRef =
        imageAlreadyChosen(alreadyCreated[0]) ?? this.buildImageRef(spec.image);
      const deployOp = await this.deployService.triggerDeployWithImage(
        application.id,
        imageRef,
        install.userId,
        { restored: !!install.restored?.job },
      );

      const deployResult = await this.waitForDeployOperation(
        deployOp.id,
        application.id,
        this.deployConfig.getCatalogInstallWaitTimeoutMs(),
        this.deployConfig.getCatalogInstallPollIntervalMs(),
        !!install.restored?.job,
      );
      if (!deployResult.ok) {
        throw new DidNotStartError(
          `${application.name} did not start: ${deployResult.error ?? 'unknown'}`,
        );
      }
      await this.assertStillWanted(install.id);
      const steps = splitAtAddress(spec.postInstall ?? []);
      await this.runLastSteps(
        install,
        withSteps(spec, steps.before),
        application.id,
        null,
      );

      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        85,
        OperationStep.CATALOG_INSTALL_CREATE_ENDPOINTS,
      );

      if (spec.type === CatalogAppType.STANDALONE) {
        if (dto.exposure === ApplicationExposure.INTERNAL) {
          this.logger.log(
            `Install ${install.id}: exposure=internal — skipping public endpoint (no Ingress/DNS/Certificate); app reachable via ForwardAuth proxy`,
          );
        } else {
          await this.maybeCreateEndpoint(install, application.id, spec);
        }
      }

      await this.assertStillWanted(install.id);
      const target = {
        name: application.name,
        image: spec.image,
        appId: application.id,
      };
      const oidc = (await this.keepsSignIn(
        install,
        steps.after,
        spec.auth,
        target.appId,
      ))
        ? null
        : await this.wireSignIn(install, spec.auth, target).catch(
            (err: unknown) => {
              throw new LastStepFailedError(
                'Sign-in for each person',
                `${err instanceof Error ? err.message : String(err)} Until this works, the app uses its own password.`,
              );
            },
          );
      await this.assertStillWanted(install.id);
      await this.runLastSteps(
        install,
        withSteps(spec, steps.after),
        application.id,
        oidc,
      );

      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        95,
        OperationStep.CATALOG_INSTALL_FINALIZE,
      );

      await this.markRunning(install.id);
      await this.updateOperation(
        operationId,
        OperationStatus.COMPLETED,
        100,
        OperationStep.CATALOG_INSTALL_FINALIZE,
      );

      this.logger.log(`Catalog install ${install.id} completed`);
    } catch (err) {
      const removed = !(await this.installRepo
        .isWanted(installId)
        .catch(() => true));
      if (removed && install) await this.uninstalls.clearLate(install);
      const cause = err instanceof Error ? err.message : String(err);
      const message = removed ? REMOVED_MEANWHILE : cause;
      this.logger.error(`Catalog install ${installId} failed: ${cause}`);
      const at = removed ? null : stoppedBy(err);
      const kept =
        !at ||
        (await this.keepPlace(installId, at).then(
          () => true,
          () => false,
        ));
      await this.writeDownFailure(async (lost) => {
        const said = lost ? LOST_DATABASE : message;
        await this.installRepo.updateStatus(
          installId,
          CatalogInstallStatus.FAILED,
          said,
        );
        await this.updateOperation(
          operationId,
          OperationStatus.FAILED,
          undefined,
          undefined,
          said,
        );
      });
      if (!kept) await this.keepPlace(installId, at);
      throw err;
    }
  }

  /** Whoever waits for an install waits in vain when it broke off with the database of Flui, and that was never written. */
  private async writeDownFailure(
    write: (lost: boolean) => Promise<void>,
  ): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        return await write(tries > 1);
      } catch (error) {
        if (tries >= WRITE_TRIES) throw error;
        this.logger.warn(`Failure not written yet: ${error.message}`);
        await this.sleep(WRITE_AGAIN_MS);
      }
    }
  }

  /** Kept on the row at once: an uninstall asked for during the wait has to find it. */
  private async recordDependency(
    install: CatalogInstallEntity,
    dependencyInstallId: string,
  ): Promise<void> {
    install.dependencyInstallIds = [
      ...new Set([
        ...(install.dependencyInstallIds ?? []),
        dependencyInstallId,
      ]),
    ];
    await this.installRepo.update(install.id, {
      dependencyInstallIds: install.dependencyInstallIds,
    });
  }

  private async assertStillWanted(installId: string): Promise<void> {
    if (!(await this.installRepo.isWanted(installId))) {
      throw new Error(REMOVED_MEANWHILE);
    }
  }

  private async markRunning(installId: string): Promise<void> {
    const written = await this.installRepo.updateStatus(
      installId,
      CatalogInstallStatus.RUNNING,
    );
    if (!written) throw new Error(REMOVED_MEANWHILE);
    await this.keepPlace(installId, null);
  }

  private async keepPlace(
    installId: string,
    stopped: ReturnType<typeof stoppedBy>,
  ): Promise<void> {
    const resume = (await this.installRepo.findById(installId))?.resume;
    if (!stopped && !resume) return;
    await this.installRepo.update(installId, {
      resume: stopped && {
        done: resume?.done ?? [],
        tries: resume?.tries ?? 0,
        ...stopped,
      },
    });
  }

  @Process(EARLIER_UNINSTALL_JOB)
  async handleEarlierUninstall(
    job: Job<CatalogUninstallJobData>,
  ): Promise<void> {
    await this.handleUninstall(job);
  }

  @Process(CATALOG_UNINSTALL_JOB)
  async handleUninstall(job: Job<CatalogUninstallJobData>): Promise<void> {
    this.logger.log(`Processing catalog uninstall ${job.data.installId}`);
    await this.uninstalls.pass(job.data, (install) =>
      this.cleanupOidcClient(install),
    );
  }

  /**
   * The client the app signs its users in with: on the customer identity
   * install the person chose, or on Flui's own identity provider for Flui
   * sign-in.
   */
  private async registerOidcClient(
    install: CatalogInstallEntity,
    fqdn: string,
    redirectUris: string[],
  ): Promise<{
    issuer: string;
    projectId: string;
    app: { appId: string; clientId: string; clientSecret?: string };
  }> {
    if (install.identityInstallId) {
      if (!this.identityPools) throw new Error(NO_SIGN_IN_SERVICE);
      const { pool, issuer } = await this.identityPools.resolve(
        install.identityInstallId,
      );
      const projectId = await pool.ensureProject(IDENTITY_PROJECT);
      const app = await pool.createClient(projectId, {
        name: install.slug,
        redirectUris,
        postLogoutRedirectUris: [`https://${fqdn}/`],
      });
      return { issuer, projectId, app };
    }
    const pat = process.env.ZITADEL_SERVICE_ACCOUNT_PAT;
    if (!pat) {
      throw new Error(NO_SIGN_IN_SERVICE);
    }
    const cluster = await this.clusterRepository.findOne({
      where: { id: install.clusterId },
    });
    if (!cluster?.masterIpAddress) {
      throw new Error(NO_SIGN_IN_SERVICE);
    }
    const providerDomain = resolveProviderHost(cluster);
    const project = await this.oidcProvider.findProjectByName(
      pat,
      providerDomain,
      'Flui',
    );
    if (!project) {
      throw new Error(NO_SIGN_IN_SERVICE);
    }
    const app = await this.oidcProvider.createWebOidcApp(
      pat,
      providerDomain,
      project.id,
      { name: install.slug, redirectUris },
    );
    return { issuer: `https://${providerDomain}`, projectId: project.id, app };
  }

  private async cleanupOidcClient(
    install: CatalogInstallEntity,
  ): Promise<void> {
    if (!install.oidcAppId || !install.oidcProjectId) return;
    try {
      const cluster = install.identityInstallId
        ? null
        : await this.clusterRepository.findOne({
            where: { id: install.clusterId },
          });
      const { identityPools, oidcProvider } = this;
      if (
        await removeOidcClient(install, cluster, {
          identityPools,
          oidcProvider,
        })
      ) {
        this.logger.log(
          `Install ${install.id}: removed its sign-in client ${install.oidcAppId}`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `Install ${install.id}: failed to remove OIDC client ${install.oidcAppId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private resolveEnv(
    envSpec: CatalogEnvVar[],
    install: CatalogInstallEntity,
  ): ResolvedEnv[] {
    const out: ResolvedEnv[] = [];
    for (const e of envSpec) {
      const override = install.envOverrides?.[e.name];

      if (isGeneratedKey(e.valueFrom)) {
        out.push({
          name: e.name,
          value: this.secretGenerator.rsaPrivateKey(
            e.valueFrom.bits ?? DEFAULT_KEY_BITS,
            e.valueFrom.format ?? 'pkcs8',
          ),
          secret: true,
        });
        continue;
      }
      if (isCertificate(e.valueFrom) || isBcrypt(e.valueFrom)) {
        out.push({ name: e.name, value: '', secret: true });
        continue;
      }
      if (e.valueFrom && 'generate' in e.valueFrom) {
        out.push({
          name: e.name,
          value: this.secretGenerator.generate(
            e.valueFrom.length,
            e.valueFrom.format ?? 'base64url',
          ),
          secret: true,
        });
        continue;
      }
      if (e.valueFrom && 'userInput' in e.valueFrom) {
        const provided =
          install.userInputs?.[e.name] ?? e.valueFrom.userInput.default ?? '';
        out.push({
          name: e.name,
          value: provided,
          secret: !!e.valueFrom.userInput.sensitive,
        });
        continue;
      }
      if (e.valueFrom && 'secretRef' in e.valueFrom) {
        throw new Error(
          `valueFrom.secretRef is not supported in Iteration 1 (var ${e.name})`,
        );
      }

      const rawValue = override ?? e.value ?? '';
      out.push({ name: e.name, value: rawValue, secret: !!e.secret });
    }
    this.deriveValues(envSpec, install, out);
    return out;
  }

  /**
   * Config files are stored as written, so they may name hosts and addresses
   * but never read a variable: secrets stay in the encrypted env.
   */
  private renderConfigFiles(
    files: CatalogConfigFile[],
    ctx: TemplateContext,
  ): CatalogConfigFile[] {
    const withoutEnv = (
      c: TemplateComponentContext,
    ): TemplateComponentContext => ({
      ...c,
      env: {},
    });
    const addressesOnly: TemplateContext = {
      app: ctx.app,
      env: {},
      self: ctx.self && withoutEnv(ctx.self),
      components: Object.fromEntries(
        Object.entries(ctx.components ?? {}).map(([name, c]) => [
          name,
          withoutEnv(c),
        ]),
      ),
    };
    return files.map((f) => ({
      ...f,
      content: this.templateResolver.resolve(f.content, addressesOnly),
    }));
  }

  /** The env a reused component was created with: its generated values are not regenerated. */
  private persistedEnv(app: ApplicationEntity): Record<string, string> {
    return Object.fromEntries(
      (app.env ?? [])
        .filter((e) => !e.externalSecretRef)
        .map((e) => [e.name, e.secret ? this.decryptStored(e.value) : e.value]),
    );
  }

  private decryptStored(value: string): string {
    try {
      return this.encryptionService.decrypt(value);
    } catch {
      return value;
    }
  }

  private deriveValues(
    envSpec: CatalogEnvVar[],
    install: CatalogInstallEntity,
    out: ResolvedEnv[],
  ): void {
    const byName = new Map(out.map((e) => [e.name, e]));
    for (const e of envSpec) {
      if (isBcrypt(e.valueFrom)) {
        const source = byName.get(e.valueFrom.bcryptOf)?.value;
        if (!source) {
          throw new Error(
            `${e.name}: bcryptOf "${e.valueFrom.bcryptOf}" has no value to hash`,
          );
        }
        byName.get(e.name)!.value = this.secretGenerator.bcrypt(source);
        continue;
      }
      if (!isCertificate(e.valueFrom)) continue;
      const key = byName.get(e.valueFrom.certificateFor)?.value;
      if (!key) {
        throw new Error(
          `${e.name}: certificateFor "${e.valueFrom.certificateFor}" names no generated key`,
        );
      }
      const pem = this.secretGenerator.certificate(
        key,
        e.valueFrom.commonName ?? install.slug,
        e.valueFrom.validDays ?? DEFAULT_CERTIFICATE_DAYS,
      );
      byName.get(e.name)!.value =
        e.valueFrom.encoding === 'base64'
          ? Buffer.from(pem).toString('base64')
          : pem;
    }
  }

  private buildTemplateContext(
    install: CatalogInstallEntity,
    env: ResolvedEnv[],
    namespace: string,
    applicationSlug: string = install.slug,
  ): TemplateContext {
    return {
      app: {
        id: install.slug,
        slug: applicationSlug,
        domain: install.requestedDomain,
        namespace,
      },
      env: Object.fromEntries(env.map((e) => [e.name, e.value])),
    };
  }

  private substituteEnvValuesWithDeps(
    envSpec: CatalogEnvVar[],
    env: ResolvedEnv[],
    ctx: TemplateContext,
    secretKeysByAlias: Record<string, Set<string>>,
    secretNameByAlias: Record<string, string>,
  ): ResolvedEnv[] {
    const EXACT_DEP_SECRET = /^\{\{\s*deps\.([^.]+)\.env\.([^.}\s]+)\s*\}\}$/;
    const ANY_DEP_SECRET = /\{\{\s*deps\.([^.]+)\.env\.([^.}\s]+)\s*\}\}/g;

    return env.map((e, idx) => {
      const rawValue = envSpec[idx]?.value ?? e.value;
      const raw = rawValue ?? '';

      const exactMatch = EXACT_DEP_SECRET.exec(raw);
      if (exactMatch) {
        const [, alias, key] = exactMatch;
        const secretKeys = secretKeysByAlias[alias];
        const secretName = secretNameByAlias[alias];
        if (secretKeys?.has(key) && secretName) {
          return {
            name: e.name,
            value: '',
            secret: true,
            externalSecretRef: { secretName, key },
          };
        }
      }

      let referencesSecret = false;
      const matches = raw.matchAll(ANY_DEP_SECRET);
      for (const m of matches) {
        const alias = m[1];
        const key = m[2];
        if (secretKeysByAlias[alias]?.has(key)) {
          referencesSecret = true;
          break;
        }
      }

      return {
        name: e.name,
        value: this.templateResolver.resolve(e.value, ctx),
        secret: e.secret || referencesSecret,
      };
    });
  }

  private buildCreateApplicationDto(
    definition: CatalogAppDefinitionEntity,
    install: CatalogInstallEntity,
    spec: CatalogSpecStandalone | CatalogSpecBuildingBlock,
    env: ResolvedEnv[],
    ctx: TemplateContext,
    allowMasterPlacement: boolean,
    withoutBackups = false,
  ): CreateApplicationDto {
    const primaryPort = spec.ports[0];
    const imageRef = this.buildImageRef(spec.image);
    const isBuildingBlock =
      definition.appType === CatalogAppType.BUILDING_BLOCK;
    const {
      manifest: manifestExposure,
      privatizable,
      effective: effectiveExposure,
    } = catalogExposure(
      spec as never,
      definition.appType,
      install.requestedExposure,
    );
    let exposure: ApplicationExposure;
    if (isBuildingBlock) exposure = ApplicationExposure.CLUSTER;
    else if (effectiveExposure === 'internal')
      exposure = ApplicationExposure.INTERNAL;
    else exposure = ApplicationExposure.PUBLIC;

    this.logger.log(
      `[exposure-debug] install=${install.id} slug=${install.slug} ` +
        `requestedExposure=${install.requestedExposure} ` +
        `spec.type=${spec.type} spec.exposure=${(spec as any).exposure} spec.privatizable=${(spec as any).privatizable} ` +
        `isBuildingBlock=${isBuildingBlock} manifestExposure=${manifestExposure} ` +
        `privatizable=${privatizable} effectiveExposure=${effectiveExposure} ` +
        `→ exposure=${exposure}`,
    );

    return {
      name: install.slug,
      description: definition.description,
      category: ApplicationCategory.USER,
      kind: definition.appKind ?? mapCatalogCategoryToKind(definition.category),
      sourceType: ApplicationSourceType.DOCKER_IMAGE,
      sourceConfig: {
        type: 'docker_image',
        imageRef,
        pullPolicy: spec.imagePullPolicy ?? 'IfNotPresent',
      },
      env: env.map((e) => ({
        name: e.name,
        value: e.value,
        secret: e.secret,
        externalSecretRef: e.externalSecretRef,
      })),
      resources: this.applyResourceOverrides(
        this.mapResources(spec.resources),
        install.resourceOverrides,
      ),
      scaling: this.mapScaling(spec.scaling),
      replicas: this.resolveReplicas(spec, install.resourceOverrides),
      port: primaryPort?.internal,
      portProtocol: primaryPort?.protocol,
      extraPorts: extraServicePorts(spec.ports),
      udpPorts:
        'udpPorts' in spec && spec.udpPorts?.length ? spec.udpPorts : null,
      allowMasterPlacement,
      healthProbe: this.mapHealthProbe(
        this.resolveHealthcheckTemplates(spec.healthcheck, ctx),
        primaryPort?.internal,
      ),
      volumes: this.mapVolumes(spec.volumes),
      workloadKind: isBuildingBlock ? 'StatefulSet' : 'Deployment',
      persistenceScope: spec.persistence?.scope ?? 'shared',
      startCommand: spec.startCommand,
      command: spec.command,
      securityContext: spec.securityContext,
      configFiles: spec.configFiles,
      companions:
        this.resolveCompanions(spec.companions, install) ??
        this.continuousBackupCompanions(
          (spec as CatalogSpecBuildingBlock).engine,
          spec.volumes,
          spec.image,
          withoutBackups,
        ),
      labels: {
        'flui.cloud/catalog-app': definition.slug,
        'flui.cloud/catalog-install': install.id,
        'flui.cloud/app-type': definition.appType,
        // Only a building block can be a datastore; standalone apps never are.
        ...(spec.type === CatalogAppType.BUILDING_BLOCK &&
          spec.engine && { 'flui.cloud/db-engine': spec.engine }),
      },
      metadata: {
        catalogInstallId: install.id,
        catalogDefinitionId: definition.id,
        catalogVersion: definition.version,
      },
      exposure,
    };
  }

  private async maybeCreateEndpoint(
    install: CatalogInstallEntity,
    applicationId: string,
    spec: CatalogSpecStandalone,
  ): Promise<void> {
    const hasExposedPort = spec.ports.some((p) => p.expose);
    if (!hasExposedPort || spec.domain?.auto === false) {
      this.logger.log(
        `Install ${install.id}: no exposed port or domain.auto=false — skipping endpoint`,
      );
      return;
    }

    if (install.skipEndpoint) {
      this.logger.log(
        `Install ${install.id}: skipEndpoint=true — user will configure domain/TLS later`,
      );
      return;
    }

    if (await this.addressOf(applicationId)) return;

    const assignment = install.requestedDomain
      ? await this.clusterDnsZoneService.getZoneForFqdn(
          install.clusterId,
          install.requestedDomain,
        )
      : await this.clusterDnsZoneService.getZoneAssignment(install.clusterId);
    const wildcardIssuer = assignment?.dnsZone?.zoneName
      ? await this.clusterDnsZoneService.resolveWildcardIssuer(
          install.clusterId,
        )
      : null;

    const domainHints = this.mapDomainSpecToEndpointDto(
      spec.domain,
      wildcardIssuer?.certificateProvider,
    );

    // Install params win over the manifest; http-01 forces a per-host cert even on a wildcard zone.
    if (install.requestedCertChallenge === 'http-01')
      domainHints.certChallenge = CertChallenge.HTTP_01;
    else if (install.requestedCertChallenge === 'dns-01')
      domainHints.certChallenge = CertChallenge.DNS_01;

    if (install.requestedHostnameMode === 'ip')
      domainHints.hostnameMode = HostnameMode.IP;
    else if (install.requestedHostnameMode === 'domain')
      domainHints.hostnameMode = HostnameMode.DOMAIN;

    if (install.requestedCertificateProvider === 'lets-encrypt')
      domainHints.certificateProvider = CertificateProvider.LETS_ENCRYPT;
    else if (install.requestedCertificateProvider === 'lets-encrypt-staging')
      domainHints.certificateProvider =
        CertificateProvider.LETS_ENCRYPT_STAGING;

    // Install param (requestedTls) wins over the manifest's domain.tls.
    const certificateRequired =
      (install.requestedTls ?? spec.domain?.tls) !== false;

    try {
      const endpoint = await this.appEndpointService.createEndpoint(
        install.clusterId,
        {
          applicationId,
          fqdn: install.requestedDomain,
          clusterDnsZoneId: assignment?.id,
          certificateRequired,
          ...domainHints,
        },
      );
      await this.installRepo.update(install.id, {
        resolvedFqdn: endpoint.fqdn,
      });
      this.logger.log(
        `Install ${install.id}: endpoint created fqdn=${endpoint.fqdn} mode=${endpoint.hostnameMode}/${endpoint.certChallenge} tls=${certificateRequired}`,
      );

      // Reconciliation is idempotent and can take a few seconds (DNS record
      // creation on the provider + Ingress apply on the cluster). Fire and
      // forget: if it errors we log, the endpoint row stays PENDING and the
      // UI can retry via POST /clusters/:id/app-endpoints/:id/reconcile.
      void this.appEndpointReconciliationService
        .reconcile(endpoint.id)
        .catch((err) =>
          this.logger.warn(
            `Endpoint reconciliation failed for ${endpoint.id} (install ${install.id}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
    } catch (err) {
      this.logger.warn(
        `Endpoint provisioning failed for install ${install.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private mapDomainSpecToEndpointDto(
    domain: CatalogDomainSpec | undefined,
    fallbackCertProvider: CertificateProvider | undefined,
  ): {
    hostnameMode?: HostnameMode;
    certChallenge?: CertChallenge;
    certificateProvider?: CertificateProvider;
  } {
    let hostnameMode: HostnameMode | undefined;
    if (domain?.hostnameMode === 'ip') hostnameMode = HostnameMode.IP;
    else if (domain?.hostnameMode === 'domain')
      hostnameMode = HostnameMode.DOMAIN;

    let certChallenge: CertChallenge | undefined;
    if (domain?.certChallenge === 'http-01')
      certChallenge = CertChallenge.HTTP_01;
    else if (domain?.certChallenge === 'dns-01')
      certChallenge = CertChallenge.DNS_01;

    let certificateProvider: CertificateProvider | undefined;
    if (domain?.certificateProvider === 'lets-encrypt-staging') {
      certificateProvider = CertificateProvider.LETS_ENCRYPT_STAGING;
    } else if (domain?.certificateProvider === 'lets-encrypt') {
      certificateProvider = CertificateProvider.LETS_ENCRYPT;
    } else {
      certificateProvider = fallbackCertProvider;
    }

    return { hostnameMode, certChallenge, certificateProvider };
  }

  private buildImageRef(image: CatalogImageSource): string {
    return buildImageRef(image);
  }

  private mapVolumes(
    volumes: CatalogVolume[] | undefined,
  ): CreateApplicationDto['volumes'] {
    if (!volumes?.length) return [];
    return volumes.map((v) => ({
      name: v.name,
      mountPath: v.mountPath,
      size: v.size ?? '1Gi',
    }));
  }

  private componentFootprint(
    component: CatalogComponent,
    install: CatalogInstallEntity,
    withoutBackups = false,
  ) {
    return {
      resources: this.applyResourceOverrides(
        this.mapResources(component.resources),
        install.resourceOverrides,
      ),
      scaling: this.mapScaling(component.scaling),
      replicas: component.scaling.horizontal.enabled
        ? (component.scaling.horizontal.min ?? 1)
        : 1,
      companions:
        this.resolveCompanions(
          (component as { companions?: CatalogCompanions }).companions,
          install,
        ) ??
        this.continuousBackupCompanions(
          component.engine,
          component.volumes,
          component.image,
          withoutBackups,
        ),
    };
  }

  /** The components still to be created, so the first ones deployed leave them their share of a guest's area. */
  private siblingsToCome(
    order: CatalogComponent[],
    index: number,
    existing: Map<string, unknown>,
    install: CatalogInstallEntity,
    withoutBackups = false,
  ): StackMember[] {
    return order
      .slice(index + 1)
      .filter((c) => !existing.has(c.name))
      .map((c) => ({
        id: `pending:${c.name}`,
        ...this.componentFootprint(c, install, withoutBackups),
      }));
  }

  private mapResources(r: CatalogResources): CreateApplicationDto['resources'] {
    return {
      cpu: {
        request: r.requests?.cpu,
        limit: r.limits?.cpu,
      },
      memory: {
        request: r.requests?.memory,
        limit: r.limits?.memory,
      },
    };
  }

  /**
   * Merge user-supplied resource overrides onto the manifest defaults.
   * Each field is individually overridable; omitted fields keep the default.
   * Used when the install request includes `resourceOverrides` to let users
   * scale down on constrained clusters or bump up preventively.
   */
  private applyResourceOverrides(
    base: CreateApplicationDto['resources'],
    overrides: CatalogInstallEntity['resourceOverrides'],
  ): CreateApplicationDto['resources'] {
    if (!overrides) return base;
    return {
      cpu: {
        request: overrides.cpu?.request ?? base?.cpu?.request,
        limit: overrides.cpu?.limit ?? base?.cpu?.limit,
      },
      memory: {
        request: overrides.memory?.request ?? base?.memory?.request,
        limit: overrides.memory?.limit ?? base?.memory?.limit,
      },
    };
  }

  /**
   * Initial replica count for the Deployment. User override wins; otherwise
   * use the manifest's horizontal.min when HPA is enabled, else 1.
   */
  private resolveReplicas(
    spec: CatalogSpecStandalone | CatalogSpecBuildingBlock,
    overrides: CatalogInstallEntity['resourceOverrides'],
  ): number {
    if (overrides?.replicas !== undefined) return overrides.replicas;
    if (spec.scaling.horizontal.enabled) {
      return spec.scaling.horizontal.min ?? 1;
    }
    return 1;
  }

  private mapScaling(s: CatalogScaling): ApplicationScaling {
    const horizontal = {
      enabled: s.horizontal.enabled,
      min: s.horizontal.min,
      max: s.horizontal.max,
      metrics: s.horizontal.metrics?.map((m) => ({
        type: m.type === 'custom' ? 'cpu' : m.type,
        utilization: m.target.value,
      })),
      behavior: s.horizontal.behavior
        ? {
            scaleUp: s.horizontal.behavior.scaleUp
              ? {
                  stabilizationWindowSeconds: this.parseDurationSeconds(
                    s.horizontal.behavior.scaleUp.stabilizationWindow,
                  ),
                  step: s.horizontal.behavior.scaleUp.step,
                }
              : undefined,
            scaleDown: s.horizontal.behavior.scaleDown
              ? {
                  stabilizationWindowSeconds: this.parseDurationSeconds(
                    s.horizontal.behavior.scaleDown.stabilizationWindow,
                  ),
                  step: s.horizontal.behavior.scaleDown.step,
                }
              : undefined,
          }
        : undefined,
    };

    const vertical = {
      enabled: s.vertical.enabled,
      mode: (s.vertical.mode ?? 'Off') as
        | 'Off'
        | 'Initial'
        | 'Recreate'
        | 'Auto',
      bounds: s.vertical.bounds,
      updatePolicy: s.vertical.updatePolicy
        ? {
            trigger: s.vertical.updatePolicy.trigger,
            cooldownSeconds: s.vertical.updatePolicy.cooldown
              ? this.parseDurationSeconds(s.vertical.updatePolicy.cooldown)
              : undefined,
          }
        : undefined,
    };

    const firstCpuMetric = s.horizontal.metrics?.find((m) => m.type === 'cpu');
    const firstMemoryMetric = s.horizontal.metrics?.find(
      (m) => m.type === 'memory',
    );

    return {
      enabled: s.horizontal.enabled,
      minReplicas: s.horizontal.min,
      maxReplicas: s.horizontal.max,
      targetCPU: firstCpuMetric?.target.value,
      targetMemory: firstMemoryMetric?.target.value,
      horizontal,
      vertical,
    };
  }

  /**
   * Resolve `{{env.X}}` / `{{app.Y}}` placeholders that appear inside a
   * healthcheck block (command args, http path, etc.). Env values and
   * template-only fields in `spec.env` already go through the resolver
   * upstream; healthchecks were missed in Iter 1 because they're out of the
   * env loop. Without this pass, a probe like
   *   exec: { command: ["pg_isready", "-U", "{{env.POSTGRES_USER}}"] }
   * reaches the pod with the literal "{{env.POSTGRES_USER}}" and the probe
   * always fails (pg_isready treats it as a user name).
   */
  /**
   * Turns the manifest's companion declaration into the row the generator
   * renders from, and refuses a malformed one.
   *
   * Checked here because the schema validator does not: `companions` is not in
   * the published spec yet, so it travels through the forward-compatible
   * fields, stripped and re-attached without validation. A companion with no
   * image would otherwise reach the cluster as a container spec Kubernetes
   * rejects, and the install would fail with the manifest's error rather than
   * the manifest's mistake.
   */
  private resolveCompanions(
    declared: CatalogCompanions | undefined,
    install: CatalogInstallEntity,
  ): CompanionsSpec | undefined {
    if (!declared) return undefined;
    // `{{app.slug}}` is deliberately NOT resolved here: an install's slug and
    // the slug of the application it mints are different strings, and the
    // objects a companion needs are named after the application. The generator
    // substitutes it, because that is where the application's own slug exists.
    const container = (c: CatalogCompanion, where: string): SidecarSpec => {
      if (!c?.name || !c?.image) {
        throw new Error(
          `catalog companion in ${where} needs both a name and an image`,
        );
      }
      return {
        name: c.name,
        image: c.image,
        imagePullPolicy: c.imagePullPolicy,
        command: c.command,
        env: c.env,
        inheritAppEnv: c.inheritAppEnv,
        mounts: c.mounts,
        cpuRequest: c.cpuRequest,
        memoryRequest: c.memoryRequest,
        cpuLimit: c.cpuLimit,
        memoryLimit: c.memoryLimit,
      };
    };

    const resolved: CompanionsSpec = {
      initContainers: declared.initContainers?.map((c) =>
        container(c, 'initContainers'),
      ),
      sidecars: declared.sidecars?.map((c) => container(c, 'sidecars')),
      volumes: declared.volumes?.map((v) => {
        if (!v?.name) throw new Error('catalog companion volume needs a name');
        if (v.secret) {
          return {
            name: v.name,
            secret: {
              secretName: v.secret.secretName,
              optional: v.secret.optional,
            },
          };
        }
        return { name: v.name, emptyDir: v.emptyDir ?? {} };
      }),
    };
    return resolved;
  }

  /**
   * The companions an engine needs to be backed up continuously.
   *
   * Attached here rather than declared in the catalog manifest, for two
   * reasons. The image is Flui's, not the app's, so its reference belongs
   * where Flui can change it — a self-hosted installation with a private
   * registry, or a node that side-loads it, must not have to edit a catalog
   * entry. And `companions` is not in the published spec, so keeping it out of
   * the seeds avoids fixing a public vocabulary before it has been lived with.
   *
   * An image that cannot be pulled keeps the pod from being Ready, and the
   * database out of its own Service: the one a release names is published
   * before it, and pinned by its content.
   */
  private continuousBackupCompanions(
    engine: string | undefined,
    volumes: Array<{ name: string; mountPath: string }> | undefined,
    server: CatalogImageSource,
    withoutBackups: boolean,
  ): CompanionsSpec | undefined {
    // Nothing is backed up in a trial area, and its memory is counted.
    if (engine !== 'mariadb' || withoutBackups) {
      return undefined;
    }
    const image = mariadbShipperImage(this.buildImageRef(server));
    const imagePullPolicy = shipperPullPolicy(image);
    // By where it is mounted, not by name: a bundle names its database volume
    // as it likes, and a mount of a volume the pod does not have is a pod the
    // cluster refuses to create.
    const dataVolume = volumes?.find(
      (v) => stripTrailingSlashes(v.mountPath) === '/var/lib/mysql',
    )?.name;
    if (!dataVolume) return undefined;

    const mounts = (readOnly: boolean) => [
      // `mariadb-backup` is a physical tool: it reads the data directory's
      // files directly and `--host` only fetches metadata, so the companion
      // must have the volume. Read-only is enough — proven, a base backup
      // streams to completion against a data directory it cannot write.
      { name: dataVolume, mountPath: '/var/lib/mysql', readOnly },
    ];
    return {
      initContainers: [
        {
          name: 'flui-mariadb-restore',
          image,
          imagePullPolicy,
          command: ['/usr/local/bin/restore.sh'],
          inheritAppEnv: true,
          // Writable here: this one exists to put a recovered data directory
          // on the volume before the server ever looks at it.
          mounts: mounts(false),
          memoryLimit: '1Gi',
        },
      ],
      sidecars: [
        {
          name: 'flui-binlog-shipper',
          image,
          imagePullPolicy,
          inheritAppEnv: true,
          mounts: [
            ...mounts(true),
            {
              name: 'flui-shipper-config',
              mountPath: '/etc/flui/shipper',
              readOnly: true,
            },
            {
              name: 'flui-shipper-spool',
              mountPath: '/var/spool/flui-binlog',
            },
          ],
          memoryLimit: '512Mi',
        },
      ],
      volumes: [
        {
          name: 'flui-shipper-config',
          // Absent until a policy exists, and delivered without a restart when
          // one is created — which is what makes turning backup on a change of
          // configuration instead of an outage of the database.
          secret: { secretName: '{{app.slug}}-binlog-shipper', optional: true },
        },
        {
          name: 'flui-shipper-spool',
          // Bounded: the spool is the container's writable layer, and a node
          // that runs out of disk evicts the pod, restarting the database.
          emptyDir: { sizeLimit: '2Gi' },
        },
      ],
    };
  }

  private resolveHealthcheckTemplates(
    hc: CatalogHealthcheck | undefined,
    ctx: TemplateContext,
  ): CatalogHealthcheck | undefined {
    if (!hc) return hc;
    const resolved: CatalogHealthcheck = { ...hc };
    if (hc.command) {
      resolved.command = hc.command.map((p) =>
        this.templateResolver.resolve(p, ctx),
      );
    }
    if (hc.path) {
      resolved.path = this.templateResolver.resolve(hc.path, ctx);
    }
    return resolved;
  }

  private mapHealthProbe(
    hc: CatalogHealthcheck | undefined,
    port?: number,
  ): ApplicationHealthProbe | undefined {
    if (!hc) return undefined;
    const base: ApplicationHealthProbe = {
      type: hc.type,
      initialDelaySeconds: hc.initialDelay
        ? this.parseDurationSeconds(hc.initialDelay)
        : 30,
      periodSeconds: hc.interval ? this.parseDurationSeconds(hc.interval) : 10,
      timeoutSeconds: hc.timeout ? this.parseDurationSeconds(hc.timeout) : 5,
      failureThreshold: hc.retries ?? 3,
    };
    if (hc.type === 'http') {
      return {
        ...base,
        httpPath: hc.path ?? '/',
        httpPort: hc.port ?? port ?? 80,
        ...(hc.httpHeaders ? { httpHeaders: hc.httpHeaders } : {}),
      };
    }
    if (hc.type === 'tcp') {
      return { ...base, tcpPort: hc.port ?? port ?? 80 };
    }
    if (hc.type === 'exec') {
      return { ...base, execCommand: hc.command ?? [] };
    }
    return base;
  }

  private parseDurationSeconds(value: string): number {
    const match = /^(\d+)\s*([smh])?$/.exec(value.trim());
    if (!match) {
      throw new Error(
        `Invalid duration "${value}"; expected "60s", "5m", "1h"`,
      );
    }
    const n = Number.parseInt(match[1], 10);
    const unit = match[2] ?? 's';
    if (unit === 's') return n;
    if (unit === 'm') return n * 60;
    if (unit === 'h') return n * 3600;
    return n;
  }

  private async waitForDeployOperation(
    operationId: string,
    applicationId: string,
    timeoutMs: number,
    pollMs: number,
    restored = false,
  ): Promise<{ ok: boolean; error?: string }> {
    const start = Date.now();
    const limitMs = timeoutMs + this.deployConfig.getImageDownloadGraceMs();
    while (Date.now() - start < limitMs) {
      const op = await this.operationRepo.findOne({
        where: { id: operationId },
      });
      if (!op) return { ok: false, error: 'deploy operation not found' };
      if (op.status === OperationStatus.COMPLETED) {
        const app = await this.applicationRepo.findById(applicationId);
        // Declared and waiting for a node is a finished install: starting is
        // the application's own state from here, and scaling's to resolve.
        if (
          app?.status === ApplicationStatus.RUNNING ||
          app?.status === ApplicationStatus.WAITING_FOR_ROOM
        ) {
          return { ok: true };
        }
        if (!app || isLeaving(app.status)) {
          return { ok: false, error: 'it was removed while it was starting' };
        }
        // The restore it was made for follows it from here.
        if (restored) return { ok: true };
      }
      if (op.status === OperationStatus.FAILED) {
        return { ok: false, error: op.errorMessage ?? 'deploy failed' };
      }
      await this.sleep(pollMs);
    }
    return {
      ok: false,
      error: `deploy did not complete within ${limitMs}ms`,
    };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async updateOperation(
    operationId: string,
    status: OperationStatus,
    progress?: number,
    currentStep?: OperationStep,
    errorMessage?: string,
  ): Promise<void> {
    const updateData: Partial<InfrastructureOperationEntity> = { status };
    if (progress !== undefined) updateData.progress = progress;
    if (currentStep !== undefined) updateData.currentStep = currentStep;
    if (errorMessage) updateData.errorMessage = errorMessage;
    if (status === OperationStatus.IN_PROGRESS) {
      updateData.startedAt = new Date();
    }
    if (
      status === OperationStatus.COMPLETED ||
      status === OperationStatus.FAILED
    ) {
      updateData.completedAt = new Date();
    }
    await this.operationRepo.update(operationId, updateData);
  }

  /**
   * Iter 4: composed stack install. Creates N applications (one per component)
   * in topological order, wires inter-component discovery via K8s DNS, and
   * provisions a single public endpoint on the component that declares an
   * exposed port. Each component can reference preceding ones via
   * `{{components.NAME.host}}` / `{{components.NAME.env.VAR}}` template paths.
   */
  private async handleComposedInstall(
    install: CatalogInstallEntity,
    definition: CatalogAppDefinitionEntity,
    spec: CatalogSpecComposed,
    operationId: string,
  ): Promise<void> {
    const includedComponents = spec.components.filter((c) =>
      this.componentIncluded(c, install, spec),
    );
    const order = this.topologicallySortComponents(includedComponents);

    await this.updateOperation(
      operationId,
      OperationStatus.IN_PROGRESS,
      20,
      OperationStep.CATALOG_INSTALL_CREATE_APPLICATIONS,
    );

    const placement = await this.placementOf(install);
    const namespace = placement.namespace;
    const place = placeOf(install);
    const slugOf = (component: string) =>
      placement.instance
        ? instanceSlug(
            partOf(place, component).componentName,
            placement.instance.code,
          )
        : `${install.slug}-${component}`;
    const ctx: TemplateContext = {
      app: {
        id: install.slug,
        slug: install.slug,
        domain: install.requestedDomain,
        namespace,
      },
      env: {},
      components: {},
    };

    const applicationIds: string[] = [];
    const degradedComponents: string[] = [];
    const secretEnvByComponent = new Map<string, Set<string>>();
    const primaryComponent = this.pickPrimaryComponent(includedComponents);
    const appIdByComponent = new Map<string, string>();

    const cluster = await this.clusterRepository.findOne({
      where: { id: install.clusterId },
    });
    const zoneAssignment = install.requestedDomain
      ? await this.clusterDnsZoneService.getZoneForFqdn(
          install.clusterId,
          install.requestedDomain,
        )
      : await this.clusterDnsZoneService.getZoneAssignment(install.clusterId);
    const componentFqdns: Record<string, string> = {};
    if (cluster && !install.skipEndpoint && spec.domain?.auto !== false) {
      // Predicted here so siblings can cross-reference before any of them
      // deploys, and it has to be predicted the same way the endpoint will
      // actually be named — otherwise a composed application wires itself to a
      // hostname nothing ends up serving.
      const tenancySubdomain = zoneAssignment?.dnsZone?.zoneName
        ? ((await this.sandboxSubdomains.activeSubdomain(
            cluster,
            namespace,
            zoneAssignment.dnsZone.zoneName,
          )) ??
          (await this.tenancySubdomains.activeSubdomain(
            cluster,
            namespace,
            zoneAssignment.dnsZone.zoneName,
          )))
        : null;
      for (const c of includedComponents) {
        if (!(c.ports ?? []).some((p) => p.expose)) continue;
        const requestedFqdn =
          c === primaryComponent
            ? (install.requestedDomain ?? undefined)
            : undefined;
        componentFqdns[c.name] = this.endpointModeResolver.resolve({
          cluster,
          clusterDnsZone: zoneAssignment ?? null,
          requestedFqdn,
          slug: slugOf(c.name),
          tenancySubdomain,
        }).fqdn;
      }
    }

    // Pre-populate every component's host/fqdn (deterministic from slug+namespace)
    // so siblings can cross-reference regardless of deploy order. `env` stays empty
    // until each deploys, so secret refs still require the producer first.
    for (const c of includedComponents) {
      ctx.components[c.name] = {
        host: `${slugOf(c.name)}-svc.${namespace}.svc.cluster.local`,
        fqdn: componentFqdns[c.name],
        env: {},
      };
    }

    const existingApps = await this.applicationRepo.findByCatalogInstall(
      install.id,
    );
    const withoutBackups = await this.isWithoutBackups(install);
    const existingByComponent = new Map(
      existingApps
        .map((a) => [a.labels?.['flui.cloud/composed-component'], a] as const)
        .filter(([name]) => !!name) as Array<
        readonly [string, (typeof existingApps)[number]]
      >,
    );

    for (let i = 0; i < order.length; i++) {
      const component = order[i];
      const componentSlug = slugOf(component.name);

      const resolvedEnv = this.resolveEnv(component.env, install);
      const componentEnvMap = Object.fromEntries(
        resolvedEnv.map((e) => [e.name, e.value]),
      );
      const componentCtx: TemplateContext = {
        ...ctx,
        env: componentEnvMap,
        self: {
          host: `${componentSlug}-svc.${namespace}.svc.cluster.local`,
          fqdn: componentFqdns[component.name],
          env: componentEnvMap,
        },
      };
      const substituted = resolvedEnv.map((e) => ({
        name: e.name,
        value: this.templateResolver.resolve(e.value, componentCtx),
        secret: e.secret || readsComponentSecret(e.value, secretEnvByComponent),
        externalSecretRef: e.externalSecretRef,
      }));
      secretEnvByComponent.set(
        component.name,
        new Set(substituted.filter((e) => e.secret).map((e) => e.name)),
      );

      const reused = existingByComponent.get(component.name);
      let application: ApplicationEntity;
      if (reused) {
        application = reused;
        this.logger.log(
          `Install ${install.id}: reusing existing component "${component.name}" (${reused.id}) — idempotent re-entry`,
        );
      } else {
        const dto = this.buildComponentCreateDto(
          definition,
          install,
          component,
          componentSlug,
          substituted,
          await this.allowMasterPlacementFor(install),
          withoutBackups,
        );
        Object.assign(dto, this.configFilesOf(component, componentCtx));
        dto.projectId = placement.project.id;
        await this.assertStillWanted(install.id);
        application = await this.applicationService.create(
          install.clusterId,
          dto,
          install.userId,
          place && partOf(place, component.name),
        );
        // Same reason as the single-application path: a component that IS a
        // datastore carries its own URL before its Secret is first written.
        if (component.engine) {
          await this.blockConnectionUrl.ensureAtGeneration(
            application,
            component.engine,
            component.ports?.[0]?.internal,
          );
        }
      }
      applicationIds.push(application.id);
      appIdByComponent.set(component.name, application.id);
      install.applicationIds = [
        ...new Set([...applicationIds, ...existingApps.map((app) => app.id)]),
      ];
      await this.installRepo.update(install.id, {
        applicationIds: install.applicationIds,
      });
      await this.joinStackOf(install);
      await this.assertStillWanted(install.id);

      const progress = 20 + Math.floor((60 * (i + 1)) / order.length);
      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        progress,
        OperationStep.CATALOG_INSTALL_DEPLOY_COMPONENTS,
      );

      const imageRef =
        imageAlreadyChosen(reused) ?? this.buildImageRef(component.image);
      const deployOp = await this.deployService.triggerDeployWithImage(
        application.id,
        imageRef,
        install.userId,
        {
          pendingSiblings: this.siblingsToCome(
            order,
            i,
            existingByComponent,
            install,
            withoutBackups,
          ),
          restored: !!install.restored?.job,
        },
      );
      const deployResult = await this.waitForDeployOperation(
        deployOp.id,
        application.id,
        this.deployConfig.getCatalogInstallWaitTimeoutMs(),
        this.deployConfig.getCatalogInstallPollIntervalMs(),
        !!install.restored?.job,
      );
      if (!deployResult.ok) {
        // An optional component (when.option) that fails readiness must not abort
        // the install — that would block the primary app's endpoint + postInstall
        // and leave it misconfigured. Degrade it; required components still fail.
        if (component.when?.option) {
          this.logger.warn(
            `Install ${install.id}: optional component "${component.name}" did not become ready (${deployResult.error ?? 'unknown'}) — continuing without it; its feature stays unavailable until it recovers.`,
          );
          degradedComponents.push(component.name);
        } else {
          throw new DidNotStartError(
            `${install.displayName} (${component.name}) did not start: ${deployResult.error ?? 'unknown'}`,
          );
        }
      }

      // Service DNS resolves as soon as the Service exists (independent of pod
      // readiness), so still expose the component to later template contexts.
      ctx.components[component.name] = {
        host: `${application.slug}-svc.${namespace}.svc.cluster.local`,
        env: this.lentEnv(reused, substituted),
        fqdn: componentFqdns[component.name],
      };
    }

    await this.assertStillWanted(install.id);
    const steps = splitAtAddress(spec.postInstall ?? []);
    if (primaryComponent && applicationIds.length) {
      await this.runLastSteps(
        install,
        withSteps(spec, steps.before),
        appIdByComponent.get(primaryComponent.name)!,
        null,
        ctx.components,
        appIdByComponent,
      );
    }
    await this.updateOperation(
      operationId,
      OperationStatus.IN_PROGRESS,
      85,
      OperationStep.CATALOG_INSTALL_CREATE_ENDPOINTS,
    );

    if (primaryComponent && applicationIds.length) {
      for (const component of order) {
        if (!(component.ports ?? []).some((p) => p.expose)) continue;
        const appId = appIdByComponent.get(component.name);
        if (!appId) continue;
        await this.createComposedComponentEndpoint(
          install,
          appId,
          spec,
          component,
          component === primaryComponent,
          componentFqdns[component.name],
        );
      }

      const primaryAppId = appIdByComponent.get(primaryComponent.name)!;
      // SSO wiring is best-effort (HTTP call to the OIDC provider): a slow or
      // unreachable provider must not abort an otherwise-deployed install.
      // Degrade SSO; reconcile re-runs it.
      let oidc: OidcWireResult | null = null;
      try {
        const target = this.signInTarget(
          spec,
          primaryComponent,
          primaryAppId,
          appIdByComponent,
        );
        oidc = (await this.keepsSignIn(
          install,
          steps.after,
          spec.auth,
          target.appId,
        ))
          ? null
          : await this.wireSignIn(install, spec.auth, target);
      } catch (err) {
        this.logger.warn(
          `Install ${install.id}: SSO wiring failed (${err instanceof Error ? err.message : String(err)}) — continuing without SSO; retry/reconcile to enable it.`,
        );
        degradedComponents.push('sso');
      }
      await this.assertStillWanted(install.id);
      await this.runLastSteps(
        install,
        withSteps(spec, steps.after),
        primaryAppId,
        oidc,
        ctx.components,
        appIdByComponent,
      );
    }

    await this.updateOperation(
      operationId,
      OperationStatus.IN_PROGRESS,
      95,
      OperationStep.CATALOG_INSTALL_FINALIZE,
    );
    await this.markRunning(install.id);
    if (degradedComponents.length) {
      this.logger.warn(
        `Install ${install.id}: completed with degraded optional components [${degradedComponents.join(', ')}] — core app is configured; retry/reconcile those components to enable their features.`,
      );
    }
    await this.updateOperation(
      operationId,
      OperationStatus.COMPLETED,
      100,
      OperationStep.CATALOG_INSTALL_FINALIZE,
    );
    this.logger.log(
      `Composed install ${install.id} completed (${order.length} components)`,
    );
  }

  private topologicallySortComponents(
    components: CatalogComponent[],
  ): CatalogComponent[] {
    const byName = new Map(components.map((c) => [c.name, c]));
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const out: CatalogComponent[] = [];
    const visit = (c: CatalogComponent) => {
      if (visited.has(c.name)) return;
      if (visiting.has(c.name)) {
        throw new Error(
          `Cyclic dependsOn detected in composed components at "${c.name}"`,
        );
      }
      visiting.add(c.name);
      for (const depName of c.dependsOn ?? []) {
        const dep = byName.get(depName);
        if (!dep) {
          throw new Error(
            `Component "${c.name}" dependsOn unknown component "${depName}"`,
          );
        }
        visit(dep);
      }
      visiting.delete(c.name);
      visited.add(c.name);
      out.push(c);
    };
    for (const c of components) visit(c);
    return out;
  }

  private pickPrimaryComponent(
    components: CatalogComponent[],
  ): CatalogComponent | undefined {
    return components.find((c) => (c.ports ?? []).some((p) => p.expose));
  }

  private isOptionEnabled(
    install: CatalogInstallEntity,
    spec: CatalogSpec,
    key: string,
  ): boolean {
    return isOptionOn(spec, install.options, key);
  }

  private componentIncluded(
    component: CatalogComponent,
    install: CatalogInstallEntity,
    spec: CatalogSpecComposed,
  ): boolean {
    const opt = component.when?.option;
    if (!opt) return true;
    return this.isOptionEnabled(install, spec, opt);
  }

  private buildComponentCreateDto(
    definition: CatalogAppDefinitionEntity,
    install: CatalogInstallEntity,
    component: CatalogComponent,
    componentSlug: string,
    env: ResolvedEnv[],
    allowMasterPlacement: boolean,
    withoutBackups = false,
  ): CreateApplicationDto {
    const imageRef = this.buildImageRef(component.image);
    const primaryPort = component.ports?.[0];
    const hasExposedPort = (component.ports ?? []).some((p) => p.expose);
    const exposure: ApplicationExposure = hasExposedPort
      ? ApplicationExposure.PUBLIC
      : ApplicationExposure.CLUSTER;

    return {
      name: componentSlug,
      slug: componentSlug,
      description: definition.description,
      category: ApplicationCategory.USER,
      kind: definition.appKind ?? mapCatalogCategoryToKind(definition.category),
      sourceType: ApplicationSourceType.DOCKER_IMAGE,
      sourceConfig: {
        type: 'docker_image',
        imageRef,
        pullPolicy: component.imagePullPolicy ?? 'IfNotPresent',
      },
      env: env.map((e) => ({
        name: e.name,
        value: e.value,
        secret: e.secret,
        externalSecretRef: e.externalSecretRef,
      })),
      // A composed install honours the same overrides a standalone one does.
      // Without this the field was accepted, echoed in the capacity preview and
      // then quietly dropped, so anyone shrinking a composed app to fit a small
      // cluster got the manifest's own numbers instead. The ceiling applies to
      // every component alike — a per-component form would need a per-component
      // field, which the request shape does not carry.
      ...this.componentFootprint(component, install, withoutBackups),
      port: primaryPort?.internal,
      portProtocol: primaryPort?.protocol,
      extraPorts: extraServicePorts(component.ports),
      udpPorts: component.udpPorts?.length ? component.udpPorts : null,
      allowMasterPlacement,
      healthProbe: component.healthcheck
        ? this.mapHealthProbe(component.healthcheck, primaryPort?.internal)
        : undefined,
      volumes: this.mapVolumes(component.volumes),
      workloadKind: (component.volumes ?? []).length
        ? 'StatefulSet'
        : 'Deployment',
      persistenceScope: component.persistence?.scope ?? 'shared',
      securityContext: component.securityContext,
      startCommand: component.startCommand,
      command: component.command,
      configFiles: component.configFiles,
      labels: {
        'flui.cloud/catalog-app': definition.slug,
        'flui.cloud/catalog-install': install.id,
        'flui.cloud/app-type': definition.appType,
        'flui.cloud/composed-component': component.name,
        ...(component.engine && { 'flui.cloud/db-engine': component.engine }),
      },
      metadata: {
        catalogInstallId: install.id,
        catalogDefinitionId: definition.id,
        catalogVersion: definition.version,
        composedComponent: component.name,
      },
      exposure,
    };
  }

  /** The address an earlier run of the same install gave it. */
  private async addressOf(applicationId: string): Promise<string | undefined> {
    const [endpoint] =
      await this.appEndpointService.listByApplicationId(applicationId);
    return endpoint?.fqdn;
  }

  private async createComposedComponentEndpoint(
    install: CatalogInstallEntity,
    applicationId: string,
    spec: CatalogSpecComposed,
    component: CatalogComponent,
    isPrimary: boolean,
    resolvedFqdn?: string,
  ): Promise<string | null> {
    if (install.skipEndpoint) {
      this.logger.log(
        `Composed install ${install.id}: skipEndpoint=true — user will configure domain/TLS later`,
      );
      return null;
    }
    if (spec.domain?.auto === false) {
      this.logger.log(
        `Composed install ${install.id}: domain.auto=false — skipping endpoint`,
      );
      return null;
    }
    const hasExposedPort = (component.ports ?? []).some((p) => p.expose);
    if (!hasExposedPort) return null;
    const already = await this.addressOf(applicationId);
    if (already) return already;

    const requestedDomain = isPrimary ? install.requestedDomain : undefined;
    const assignment = requestedDomain
      ? await this.clusterDnsZoneService.getZoneForFqdn(
          install.clusterId,
          requestedDomain,
        )
      : await this.clusterDnsZoneService.getZoneAssignment(install.clusterId);
    const wildcardIssuer = assignment?.dnsZone?.zoneName
      ? await this.clusterDnsZoneService.resolveWildcardIssuer(
          install.clusterId,
        )
      : null;

    const domainHints = this.mapDomainSpecToEndpointDto(
      spec.domain,
      wildcardIssuer?.certificateProvider,
    );

    // Install params win over the manifest; http-01 forces a per-host cert even on a wildcard zone.
    if (install.requestedCertChallenge === 'http-01')
      domainHints.certChallenge = CertChallenge.HTTP_01;
    else if (install.requestedCertChallenge === 'dns-01')
      domainHints.certChallenge = CertChallenge.DNS_01;

    if (install.requestedHostnameMode === 'ip')
      domainHints.hostnameMode = HostnameMode.IP;
    else if (install.requestedHostnameMode === 'domain')
      domainHints.hostnameMode = HostnameMode.DOMAIN;

    if (install.requestedCertificateProvider === 'lets-encrypt')
      domainHints.certificateProvider = CertificateProvider.LETS_ENCRYPT;
    else if (install.requestedCertificateProvider === 'lets-encrypt-staging')
      domainHints.certificateProvider =
        CertificateProvider.LETS_ENCRYPT_STAGING;

    // Install param (requestedTls) wins over the manifest's domain.tls.
    const certificateRequired =
      (install.requestedTls ?? spec.domain?.tls) !== false;

    try {
      const endpoint = await this.appEndpointService.createEndpoint(
        install.clusterId,
        {
          applicationId,
          fqdn: resolvedFqdn ?? requestedDomain,
          clusterDnsZoneId: assignment?.id,
          certificateRequired,
          ...domainHints,
        },
      );
      if (isPrimary) {
        await this.installRepo.update(install.id, {
          resolvedFqdn: endpoint.fqdn,
        });
      }
      void this.appEndpointReconciliationService
        .reconcile(endpoint.id)
        .catch((err) =>
          this.logger.warn(
            `Composed endpoint reconciliation failed for ${endpoint.id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
      return endpoint.fqdn;
    } catch (err) {
      this.logger.warn(
        `Composed endpoint creation failed for component "${component.name}" of install ${install.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  private signInTarget(
    spec: CatalogSpecComposed,
    primaryComponent: CatalogComponent,
    primaryAppId: string,
    appIdByComponent: Map<string, string>,
  ): { name: string; image: CatalogImageSource; appId: string } {
    // OIDC env/config targets the component that speaks OIDC (may differ from the exposed one), else the primary.
    const name = spec.auth?.oidc?.targetComponent;
    const appId = name && appIdByComponent.get(name);
    return {
      ...((name && spec.components.find((c) => c.name === name)) ||
        primaryComponent),
      appId: appId || primaryAppId,
    };
  }

  private async wireSignIn(
    install: CatalogInstallEntity,
    auth: CatalogAuth | undefined,
    target: { name: string; image: CatalogImageSource; appId: string },
  ): Promise<OidcWireResult | null> {
    const mode = install.authMode ?? auth?.default ?? auth?.mode ?? 'native';
    if (mode !== 'oidc') return null;
    if (!auth?.oidc) {
      this.logger.warn(
        `Install ${install.id}: authMode=oidc but spec.auth.oidc missing — skipping SSO wiring`,
      );
      return null;
    }
    const fresh = await this.installRepo.findById(install.id);
    const fqdn = fresh?.resolvedFqdn;
    if (!fqdn || install.requestedTls === false) {
      throw new Error(
        'It needs a public address with https. Without one, install the app again with its own password.',
      );
    }
    const paths = auth.oidc.redirectPaths ?? ['/auth/login'];
    const registered = await this.registerOidcClient(
      install,
      fqdn,
      paths.map((p) => `https://${fqdn}${p}`),
    );
    const { issuer, app } = registered;
    this.logger.log(
      `Install ${install.id}: registered OIDC client ${app.clientId} for ${fqdn}`,
    );
    await this.installRepo.update(install.id, {
      oidcAppId: app.appId,
      oidcProjectId: registered.projectId,
    });

    const result: OidcWireResult = {
      issuerUrl: issuer,
      clientId: app.clientId,
      clientSecret: app.clientSecret ?? '',
    };

    const entity = await this.applicationRepo.findById(target.appId);
    if (!entity) return result;
    const env = [...(entity.env ?? [])];
    // One that was wired before keeps one of each.
    const put = (variable: (typeof env)[number]) => {
      const i = env.findIndex((e) => e.name === variable.name);
      if (i >= 0) env[i] = variable;
      else env.push(variable);
    };
    let configFiles: Array<{ path: string; content: string }> | undefined;

    if (auth.oidc.configFile) {
      const cf = auth.oidc.configFile;
      const content = cf.template
        .replaceAll('{{oidc.issuerUrl}}', issuer)
        .replaceAll('{{oidc.clientId}}', app.clientId)
        .replaceAll('{{oidc.clientSecret}}', app.clientSecret ?? '');
      configFiles = [{ path: cf.path, content }];
      put({ name: cf.env, value: cf.path });
    } else if (auth.oidc.envMapping) {
      const m = auth.oidc.envMapping;
      if (m.issuerUrl) put({ name: m.issuerUrl, value: issuer });
      if (m.clientId) put({ name: m.clientId, value: app.clientId });
      if (m.clientSecret)
        put({
          name: m.clientSecret,
          value: this.encryptionService.encrypt(app.clientSecret ?? ''),
          secret: true,
        });
      if (m.enabledFlag) put({ name: m.enabledFlag, value: 'true' });
    }

    // OIDC-only extra env; replaces any same-named entry already present.
    if (auth.oidc.extraEnv) {
      for (const [name, value] of Object.entries(auth.oidc.extraEnv)) {
        const i = env.findIndex((e) => e.name === name);
        if (i >= 0) env[i] = { ...env[i], value };
        else env.push({ name, value });
      }
    }

    if (!configFiles && !auth.oidc.envMapping && !auth.oidc.extraEnv) {
      this.logger.log(
        `Install ${install.id}: OIDC client registered; ${target.name} configured via postInstall — no redeploy`,
      );
      return result;
    }

    await this.applicationRepo.update(target.appId, {
      env,
      ...(configFiles ? { configFiles } : {}),
    });

    const imageRef =
      imageAlreadyChosen(entity) ?? this.buildImageRef(target.image);
    const op = await this.deployService.triggerDeployWithImage(
      target.appId,
      imageRef,
      install.userId,
    );
    const deployed = await this.waitForDeployOperation(
      op.id,
      target.appId,
      this.deployConfig.getCatalogInstallWaitTimeoutMs(),
      this.deployConfig.getCatalogInstallPollIntervalMs(),
    );
    if (!deployed.ok) {
      throw new Error(
        `${target.name} did not start again with it: ${deployed.error ?? 'unknown'}.`,
      );
    }
    this.logger.log(
      `Install ${install.id}: SSO wired + ${target.name} redeployed`,
    );
    return result;
  }

  /**
   * For an install copied from another one, whose parts already run. `hosts`
   * is where each of its applications will answer. A step that names an
   * address or a sign-in the copy does not have is left out.
   */
  async finishCopy(
    installId: string,
    hosts: Record<string, string> = {},
  ): Promise<void> {
    const install = await this.installRepo.findById(installId);
    const { spec } = restoredManifest(
      (await this.definitionRepo.findById(install.catalogAppDefinitionId))
        .manifest,
      install.restored,
    );
    const parts = new Map<string, string>();
    const components: Record<string, TemplateComponentContext> = {};
    for (const id of install.applicationIds) {
      const app = await this.applicationRepo.findById(id);
      const name = app?.metadata?.composedComponent as string | undefined;
      if (!name) continue;
      parts.set(name, id);
      components[name] = {
        host: `${app.slug}-svc.${app.k8sNamespace}.svc.cluster.local`,
        env: {},
        ...(hosts[id] ? { fqdn: hosts[id] } : {}),
      };
    }
    const primary =
      spec.type === CatalogAppType.COMPOSED
        ? parts.get(this.pickPrimaryComponent(spec.components)?.name)
        : install.applicationIds[0];
    const postInstall = (spec.postInstall ?? []).filter((step) => {
      const needs = stepNeeds(step);
      return (
        !needs.calls &&
        !needs.signIn &&
        (!needs.ownAddress || !!hosts[primary]) &&
        needs.addressesOf.every((name) => !!components[name]?.fqdn)
      );
    });
    await this.maybeRunPostInstall(
      install,
      { ...spec, postInstall },
      primary,
      null,
      components,
      parts,
      hosts[primary],
    );
  }

  /** The last steps of an install: each is tried again for a while, and one that never succeeds stops it. */
  private async runLastSteps(
    install: CatalogInstallEntity,
    spec: CatalogSpec,
    primaryAppId: string,
    oidc: OidcWireResult | null,
    components: Record<string, TemplateComponentContext> = {},
    appIdByComponent: Map<string, string> = new Map(),
  ): Promise<void> {
    const kept = (await this.installRepo.findById(install.id))?.resume;
    const done = new Set(kept?.done);
    for (const step of spec.postInstall ?? []) {
      if (done.has(step.name) || !stepApplies(step, spec, install)) continue;
      const optional = mayBeMissing(step);
      if (stepNeeds(step).signIn && !oidc) {
        this.logger.warn(
          `Install ${install.id}: postInstall "${step.name}" needs a sign-in that was not set up — skipping`,
        );
        continue;
      }
      const reason = await this.runUntilDone(install.id, () =>
        this.runStep(
          install,
          step,
          primaryAppId,
          oidc,
          components,
          appIdByComponent,
        ),
      );
      await this.assertStillWanted(install.id);
      if (reason && !optional) throw new LastStepFailedError(step.name, reason);
      if (reason) continue;
      done.add(step.name);
      await this.installRepo.update(install.id, {
        resume: {
          stoppedAt: 'step',
          tries: kept?.tries ?? 0,
          done: [...done],
        },
      });
    }
  }

  /** Null once it went through, otherwise why the last try did not. */
  private async runUntilDone(
    installId: string,
    run: () => Promise<string | null>,
  ): Promise<string | null> {
    for (const pause of STEP_PAUSES_MS) {
      if (!(await run())) return null;
      await this.sleep(pause);
      await this.assertStillWanted(installId);
    }
    return run();
  }

  /** A sign-in made by an earlier run stays, unless a step still needs its secret, which only a new one gives. */
  private async keepsSignIn(
    install: CatalogInstallEntity,
    steps: CatalogPostInstallStep[],
    auth: CatalogAuth | undefined,
    appId: string,
  ): Promise<boolean> {
    if (!install.oidcAppId) return false;
    const done = (await this.installRepo.findById(install.id))?.resume?.done;
    const wanted = steps.some(
      (step) => stepNeeds(step).signIn && !done?.includes(step.name),
    );
    // The client is written down before the application is told of it.
    const told =
      auth?.oidc?.configFile?.env ?? auth?.oidc?.envMapping?.clientId;
    const untold =
      !!told &&
      !(await this.applicationRepo.findById(appId))?.env?.some(
        ({ name }) => name === told,
      );
    if (wanted || untold) await this.cleanupOidcClient(install);
    return !wanted && !untold;
  }

  private async maybeRunPostInstall(
    install: CatalogInstallEntity,
    spec: CatalogSpec,
    primaryAppId: string,
    oidc: OidcWireResult | null,
    components: Record<string, TemplateComponentContext> = {},
    appIdByComponent: Map<string, string> = new Map(),
    host?: string,
  ): Promise<void> {
    for (const step of spec.postInstall ?? []) {
      if (!stepApplies(step, spec, install)) continue;
      await this.runStep(
        install,
        step,
        primaryAppId,
        oidc,
        components,
        appIdByComponent,
        host,
      );
    }
  }

  /** Null when it went through, otherwise why it did not. */
  private async runStep(
    install: CatalogInstallEntity,
    step: CatalogPostInstallStep,
    primaryAppId: string,
    oidc: OidcWireResult | null,
    components: Record<string, TemplateComponentContext>,
    appIdByComponent: Map<string, string>,
    host?: string,
  ): Promise<string | null> {
    const fqdn =
      host ?? (await this.installRepo.findById(install.id))?.resolvedFqdn ?? '';
    const ctx = this.postInstallContext(install, fqdn, oidc, components);
    const render = (s: string): string =>
      renderPlaceholders(s, (k) => ctx[k.trim()] ?? '');
    try {
      if (step.exec) {
        const component = step.exec.component;
        const target = component
          ? appIdByComponent.get(component)
          : primaryAppId;
        // The component is an option of the app that was not chosen.
        if (!target) {
          this.logger.warn(
            `Install ${install.id}: postInstall "${step.name}" names component "${component}", which this install does not have — skipping`,
          );
          return null;
        }
        await this.runPostInstallExec(install, target, step, render);
      } else if (step.http) {
        await this.runPostInstallHttp(install, fqdn, step, render);
      }
      return null;
    } catch (err) {
      const reason = whyStepFailed(err);
      this.logger.warn(
        `Install ${install.id}: postInstall "${step.name}" failed: ${reason}`,
      );
      return reason;
    }
  }

  private configFilesOf(
    component: CatalogComponent,
    ctx: TemplateContext,
  ): { configFiles?: CatalogConfigFile[] } {
    return component.configFiles?.length
      ? { configFiles: this.renderConfigFiles(component.configFiles, ctx) }
      : {};
  }

  /** What a component lends later ones: what it was created with, when a previous run created it. */
  private lentEnv(
    reused: ApplicationEntity | undefined,
    substituted: Array<{ name: string; value: string }>,
  ): Record<string, string> {
    return reused
      ? this.persistedEnv(reused)
      : Object.fromEntries(substituted.map((e) => [e.name, e.value]));
  }

  private postInstallContext(
    install: CatalogInstallEntity,
    fqdn: string,
    oidc: OidcWireResult | null,
    components: Record<string, TemplateComponentContext>,
  ): Record<string, string> {
    const ctx: Record<string, string> = {
      'install.userEmail': install.userEmail ?? '',
      'install.resolvedFqdn': fqdn,
      'generate.password': `${randomUUID()}aA1!`,
      ...(oidc
        ? {
            'oidc.issuerUrl': oidc.issuerUrl,
            'oidc.clientId': oidc.clientId,
            'oidc.clientSecret': oidc.clientSecret,
          }
        : {}),
    };
    for (const [name, c] of Object.entries(components)) {
      if (c.host) ctx[`components.${name}.host`] = c.host;
      if (c.fqdn) ctx[`components.${name}.fqdn`] = c.fqdn;
    }
    return ctx;
  }

  private async runPostInstallHttp(
    install: CatalogInstallEntity,
    fqdn: string,
    step: CatalogPostInstallStep,
    render: (s: string) => string,
  ): Promise<void> {
    if (!fqdn)
      throw new Error('It needs the address of the app, and there is none.');
    const expect = step.http.expectStatus ?? [200, 201];
    const resp = await fetch(`http://${fqdn}${step.http.path}`, {
      method: step.http.method,
      headers: {
        'Content-Type': 'application/json',
        ...step.http.headers,
      },
      body: step.http.body ? render(step.http.body) : undefined,
    });
    if (!expect.includes(resp.status)) {
      throw new Error(`The app answered ${resp.status}.`);
    }
    this.logger.log(
      `Install ${install.id}: postInstall "${step.name}" → ${resp.status}`,
    );
  }

  private async runPostInstallExec(
    install: CatalogInstallEntity,
    applicationId: string,
    step: CatalogPostInstallStep,
    render: (s: string) => string,
  ): Promise<void> {
    const app = await this.applicationRepo.findById(applicationId);
    if (!app) throw new Error('The application it runs in is gone.');
    const out = await this.kubernetesService.execInPod(
      await this.getClusterKubeconfigContent(install.clusterId),
      app.k8sNamespace,
      `flui-app-id=${applicationId}`,
      step.exec.container ?? app.slug,
      step.exec.command.map(render),
    );
    this.logger.log(
      `Install ${install.id}: postInstall "${step.name}" exec ok${
        out?.trim() ? ` — ${out.trim().slice(0, 200)}` : ''
      }`,
    );
  }

  private async getClusterKubeconfigContent(
    clusterId: string,
  ): Promise<string> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
    });
    if (!cluster?.kubeconfigEncrypted) {
      throw new Error(`Kubeconfig not available for cluster ${clusterId}`);
    }
    const kubeconfig = this.encryptionService.decrypt(
      cluster.kubeconfigEncrypted,
    );
    return overrideKubeconfigServer(kubeconfig);
  }
}
