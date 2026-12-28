import { Processor, Process, InjectQueue } from '@nestjs/bull';
import {
  Inject,
  Logger,
  forwardRef,
  Optional,
  BadRequestException,
} from '@nestjs/common';
import { Job, Queue } from 'bull';
import { ModuleRef } from '@nestjs/core';
import { DbPoolerService } from '../../catalog/services/db-pooler.service';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as k8s from '@kubernetes/client-node';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import {
  ClusterEntity,
  isControlClusterType,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { AppRevisionsRepository } from '../repositories/app-revisions.repository';
import { AppResourcesRepository } from '../repositories/app-resources.repository';
import {
  ApplicationManifestGeneratorService,
  GeneratedManifest,
} from '../services/application-manifest-generator.service';
import { ApplicationReconciliationService } from '../services/application-reconciliation.service';
import { WorkloadNamespaceService } from '../services/workload-namespace.service';
import {
  DeployApplicationJobData,
  DeleteApplicationJobData,
  NEVER_QUEUED_MESSAGE,
} from '../services/application-deploy.service';
import {
  authorshipOf,
  isOvertaken,
  isLeaving,
} from '../services/release-gate.core';
import { ApplicationEntity } from '../entities/application.entity';
import { pinnedTo } from '../utils/image-digest.util';
import { RevisionRecordService } from '../services/revision-record.service';
import { WaitingForRoomError } from '../../infrastructure/shared/utils/waits-for-room.util';
import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { ApplicationResourceStatus } from '../enums/application-resource-status.enum';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { AppEventType } from '../enums/app-event-type.enum';
import { ApplicationEventsGateway } from '../gateway/application-events.gateway';
import { GhcrSecretRefreshService } from '../services/ghcr-secret-refresh.service';
import { DeploymentGuardService } from '../../scaling/services/deployment-guard.service';
import { DeployConfigService } from '../services/deploy-config.service';
import { ApplicationExposure } from '../enums/application-exposure.enum';
import { AppEndpointService } from '../../dns/services/app-endpoint.service';
import { InstanceReferencesService } from '../../stacks/services/instance-references.service';
import { DockerImageSourceConfig } from '../interfaces/source-config.interface';
import { AppEndpointReconciliationService } from '../../dns/services/app-endpoint-reconciliation.service';
import { ApplicationSourceDeployService } from '../services/application-source-deploy.service';
import { findSystemAppByLabel } from '../constants/system-app-catalog';
import { ApplicationResourceKind } from '../enums/application-resource-kind.enum';
import { DedicatedPlacementService } from '../services/dedicated-placement.service';
import { ApplicationTeardownService } from './application-teardown.service';
import { writeOperationProgress } from './operation-progress.util';
import {
  ATTACHED_SERVICES_PORT,
  AttachedServicesPort,
} from '../interfaces/attached-services.port';
import { droppedAutoscalers } from '../utils/dropped-autoscaler.util';
import { ScheduledJobsService } from '../services/scheduled-jobs.service';
import { applyAppManifest } from '../utils/app-manifest-scope';
import {
  POOLER_OF_LABEL,
  poolerManifestsToApply,
} from '../utils/db-pooler.core';
import { stillRestoring } from '../utils/still-restoring.util';
import { assertSecretReferences } from '../utils/secret-reference.policy';
import { withGuestRuntime } from '../utils/guest-runtime';
import { withInstanceRuntime } from '../utils/runtime-rules';
import { SandboxTenantEntity } from '../../sandbox/entities/sandbox-tenant.entity';
import { areaRefusal, claimedAreaOf } from '../utils/guest-area';
import { areaInUse, fitStackToArea, Footprint } from '../utils/guest-area-fit';
import { loadSandboxQuota } from '../../sandbox/constants/sandbox-quota.manifest';
import {
  CONNECTION_URL_KEY,
  DIRECT_URL_KEY,
} from '../../attached-services/connection-url.core';
import { assertMayStart, isHeldBack } from '../../stacks/release-hold';

/** The restore point is seconds; the copies it starts are not waited for. */
const PRE_DEPLOY_BACKUP_TIMEOUT_MS = 2 * 60 * 1000;

/**
 * A system app's row takes its image from the live Deployment whenever a copy
 * of the API boots, so a job retried after a restart would roll out whatever
 * happens to be running. It rolls out the image it was queued for instead.
 */
export function withQueuedImage<T extends { imageRef?: string | null }>(
  app: T,
  deployType: 'initial' | 'update' | 'rollback',
  queuedImageRef: string | undefined,
): T {
  if (deployType === 'rollback' || !queuedImageRef) return app;
  return { ...app, imageRef: queuedImageRef };
}

const DELETED_MEANWHILE =
  'This application was deleted, so the deploy stopped. Nothing of it is kept running.';

@Processor('application-deploy')
export class ApplicationDeployProcessor {
  private readonly logger = new Logger(ApplicationDeployProcessor.name);

  constructor(
    @InjectRepository(SandboxTenantEntity)
    private readonly tenants: Repository<SandboxTenantEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operationRepository: Repository<InfrastructureOperationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    private readonly kubernetesService: KubernetesService,
    private readonly encryptionService: EncryptionService,
    private readonly applicationsRepository: ApplicationsRepository,
    private readonly appRevisionsRepository: AppRevisionsRepository,
    private readonly appResourcesRepository: AppResourcesRepository,
    private readonly manifestGenerator: ApplicationManifestGeneratorService,
    private readonly reconciliationService: ApplicationReconciliationService,
    private readonly workloadNamespace: WorkloadNamespaceService,
    private readonly eventsGateway: ApplicationEventsGateway,
    private readonly ghcrSecretRefresh: GhcrSecretRefreshService,
    private readonly deployConfig: DeployConfigService,
    private readonly dedicatedPlacement: DedicatedPlacementService,
    private readonly teardown: ApplicationTeardownService,
    @Optional()
    @Inject(forwardRef(() => DeploymentGuardService))
    private readonly deploymentGuard?: DeploymentGuardService,
    @Optional()
    @Inject(forwardRef(() => AppEndpointService))
    private readonly appEndpointService?: AppEndpointService,
    @Optional()
    @Inject(forwardRef(() => AppEndpointReconciliationService))
    private readonly appEndpointReconciliationService?: AppEndpointReconciliationService,
    @Optional()
    @Inject(forwardRef(() => ApplicationSourceDeployService))
    private readonly applicationSourceDeployService?: ApplicationSourceDeployService,
    @Optional()
    @InjectQueue('backup')
    private readonly backupQueue?: Queue,
    // Read-only here: the processor never provisions anything, it only refuses
    // to render an application whose declared services are not ready.
    @Optional()
    @Inject(ATTACHED_SERVICES_PORT)
    private readonly attachedServices?: AttachedServicesPort,
    @Optional()
    private readonly scheduledJobs?: ScheduledJobsService,
    @Optional()
    private readonly moduleRef?: ModuleRef,
    @Optional()
    private readonly revisionRecord?: RevisionRecordService,
    @Optional()
    private readonly instanceReferences?: InstanceReferencesService,
  ) {}

  /**
   * The single guardian that keeps a half-attached application from going green.
   *
   * Everything else about attaching a service can fail in a place a person is
   * looking at — a refused manifest, a failed install, a timed-out wait. This is
   * the one that catches what got past all of them: if a row says the service is
   * not ready, the deploy does not render. An application that reached its pod
   * without its database would answer health checks and be reported RUNNING,
   * which is the failure that costs the most to notice.
   */
  private async assertAttachedServicesReady(
    app: ApplicationEntity,
  ): Promise<void> {
    if (!this.attachedServices) return;
    const attachments = await this.attachedServices.attachmentsOf(app.id);
    const notReady = attachments.filter((a) => a.status !== 'READY');
    if (!notReady.length) return;

    throw new Error(
      `${app.name} declares ${notReady.length} attached service(s) that are not ready: ` +
        notReady
          .map((a) => {
            const reasonLabel = a.statusReason ? ` — ${a.statusReason}` : '';
            return `${a.name} (${a.block}) is ${a.status}${reasonLabel}`;
          })
          .join('; ') +
        '. Deploying now would start the application without them.',
    );
  }

  /**
   * Auto-pin a dedicated app to the worker with the most free capacity, unless
   * it is already pinned or opted into the master. Single chokepoint for both
   * catalog and app deploys.
   *
   * With no worker node, the fallback depends on cluster type. A workload
   * cluster's sole node is a k3s server, but the cluster exists only to host
   * workloads — there is no Flui control plane on it to protect — so a dedicated
   * app lands on it automatically, no --allow-master needed. A control cluster's
   * master runs Flui itself, so that still requires the explicit escape hatch
   * (app.allowMasterPlacement) and otherwise fails loudly.
   */
  private async ensureDedicatedPlacement(
    app: ApplicationEntity,
  ): Promise<ApplicationEntity> {
    if (app.persistenceScope !== 'dedicated') return app;
    if (app.dedicatedNodeName || app.allowMasterPlacement) return app;

    const worker = await this.dedicatedPlacement.selectBestWorker(app);
    if (worker) {
      this.logger.warn(
        `Dedicated app ${app.slug} auto-pinned to worker ${worker} (most free capacity)`,
      );
      const updated = await this.applicationsRepository.update(app.id, {
        dedicatedNodeName: worker,
      });
      return updated ?? app;
    }

    const cluster = await this.clusterRepository.findOne({
      where: { id: app.clusterId },
    });
    if (cluster && !isControlClusterType(cluster.clusterType)) {
      this.logger.warn(
        `Dedicated app ${app.slug} placed on the master of workload cluster ` +
          `${cluster.name} — no worker node, and none is required on a workload cluster`,
      );
      const updated = await this.applicationsRepository.update(app.id, {
        allowMasterPlacement: true,
      });
      app.allowMasterPlacement = true;
      return updated ?? app;
    }

    throw new BadRequestException({
      code: 'NO_WORKER_FOR_DEDICATED_APP',
      message:
        `App "${app.slug}" uses dedicated (node-local) storage, which must run on a ` +
        `worker node, but this cluster has none. Add one with \`flui node add\`, or ` +
        `redeploy with --allow-master to place it on the control-plane node.`,
    });
  }

  /**
   * The backup taken before a deploy, when the application asks for one:
   * a restore point for a continuous database, recorded before anything
   * changes, and copies of the other volumes, started and not waited for.
   * `required` fails the deploy when the restore point cannot be recorded;
   * `best_effort` logs it and deploys.
   */
  private async runPreDeploySnapshotHook(
    app: ApplicationEntity,
    operationId: string,
  ): Promise<void> {
    if (!app.preDeploySnapshotEnabled || !this.backupQueue) return;
    const policy = app.preDeploySnapshotPolicy ?? 'best_effort';
    try {
      const job = await this.backupQueue.add(
        'pre-deploy-snapshot-trigger',
        { applicationId: app.id, deployId: operationId },
        { attempts: 1, removeOnComplete: true, removeOnFail: true },
      );
      await Promise.race([
        job.finished(),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('the backup before the deploy timed out')),
            PRE_DEPLOY_BACKUP_TIMEOUT_MS,
          ),
        ),
      ]);
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      if (policy === 'required') {
        throw new Error(`Backup before the deploy failed (required): ${msg}`);
      }
      this.logger.warn(
        `[pre-deploy-backup] best-effort failure for app ${app.id}: ${msg}. Deploy continues.`,
      );
    }
  }

  /** A protected cluster gives a newly deployed application its policy without waiting for the sweep. */
  private async queueClusterProtection(applicationId: string): Promise<void> {
    await this.backupQueue
      ?.add(
        'protect-new-application',
        { applicationId },
        { attempts: 1, removeOnComplete: true, removeOnFail: true },
      )
      .catch((err: Error) =>
        this.logger.warn(
          `[deploy] backup protection of ${applicationId} left to the sweep: ${err.message}`,
        ),
      );
  }

  /**
   * After a successful deploy, ensure that an `exposure=internal` app has
   * its `endpointType=INTERNAL` AppEndpoint row + reconciliation triggered.
   * Idempotent (createInternalEndpoint short-circuits when one exists).
   * Failures are non-fatal: we log and proceed — the user can retry by
   * triggering the reconciliation manually from the dashboard.
   */
  private async ensureInternalEndpoint(
    application: ApplicationEntity,
  ): Promise<void> {
    if (application.stackInstanceId) return;
    if (application.exposure !== ApplicationExposure.INTERNAL) return;
    if (!this.appEndpointService || !this.appEndpointReconciliationService) {
      this.logger.warn(
        `ensureInternalEndpoint(${application.id}): AppEndpointService not wired, skipping (likely a test harness)`,
      );
      return;
    }
    try {
      const endpoint =
        await this.appEndpointService.createInternalEndpoint(application);
      this.appEndpointReconciliationService
        .reconcile(endpoint.id)
        .catch((err) =>
          this.logger.warn(
            `Internal endpoint reconciliation failed for ${endpoint.id} (app ${application.id}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
    } catch (err) {
      this.logger.warn(
        `ensureInternalEndpoint(${application.id}) failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  @Process('deploy-application')
  async handleDeploy(job: Job<DeployApplicationJobData>): Promise<void> {
    const {
      operationId,
      applicationId,
      deployType,
      rollbackRevisionNumber,
      rollbackReason,
      imageRef: pinnedImageRef,
    } = job.data;

    this.logger.log(
      `Processing deploy job for application ${applicationId}, type: ${deployType}`,
    );

    const startedAt = Date.now();
    const opType =
      deployType === 'rollback'
        ? OperationType.ROLLBACK_APPLICATION
        : OperationType.DEPLOY_APPLICATION;
    let applied: { cluster: ClusterEntity; app: ApplicationEntity } | null =
      null;

    try {
      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        0,
        OperationStep.APP_DEPLOY_INIT,
      );
      this.eventsGateway.emitOperationProgress(applicationId, {
        appId: applicationId,
        operationId,
        operationType: opType,
        percentage: 0,
        currentStep: 1,
        totalSteps: 5,
        message: 'Initializing deployment...',
        timestamp: new Date(),
      });

      const app = await this.applicationsRepository.findById(applicationId);
      if (!app) {
        throw new Error(`Application ${applicationId} not found`);
      }
      if (isLeaving(app.status)) throw new Error(DELETED_MEANWHILE);

      // Generation fencing: a deploy enqueued for an older desired image has been
      // superseded by a newer setDesiredImage. Skip it rather than roll the app
      // back to a stale image — this is what makes concurrent deploys converge
      // instead of oscillating. (Jobs enqueued before generations existed carry
      // no generation and are never fenced.)
      if (isOvertaken(job.data.generation, app.desiredImageGeneration)) {
        await this.finishOvertaken(operationId, app, job.data.generation);
        return;
      }
      if (!job.data.byCopy) {
        await assertMayStart(this.clusterRepository.manager, app);
      }

      const cluster = await this.clusterRepository.findOne({
        where: { id: app.clusterId },
      });
      if (!cluster?.kubeconfigEncrypted) {
        throw new Error(
          `Cluster ${app.clusterId} not found or kubeconfig missing`,
        );
      }

      const kubeconfig = this.encryptionService.decrypt(
        cluster.kubeconfigEncrypted,
      );

      await this.assertAttachedServicesReady(app);

      const placedApp = await this.ensureDedicatedPlacement(app);

      // If rollback, restore config from target revision
      let appForManifests = placedApp;
      if (deployType === 'rollback' && rollbackRevisionNumber) {
        // Read again: preparing takes a while, and restoring writes the older
        // configuration over whatever a newer release has just stored.
        const latest = await this.applicationsRepository.findById(app.id);
        if (isOvertaken(job.data.generation, latest?.desiredImageGeneration)) {
          await this.finishOvertaken(operationId, latest, job.data.generation);
          return;
        }
        appForManifests = await this.restoreFromRevision(
          app,
          rollbackRevisionNumber,
        );
      }

      appForManifests = await this.withSettledAddresses(appForManifests);

      const area = await claimedAreaOf(app, this.tenants);
      const outsideArea = areaRefusal(app, area);
      if (outsideArea) throw new Error(outsideArea);

      // Ensure target namespace exists (creates it on first deploy, no-op afterwards)
      const instance = await this.workloadNamespace.ensure(
        kubeconfig,
        app.k8sNamespace,
        {
          'flui.cloud/tier': 'user',
          ...(app.projectId ? { 'flui.cloud/project': app.projectId } : {}),
        },
        app.systemProtected ? undefined : app.clusterId,
        app.stackInstanceId,
      );

      // RAW_MANIFEST system apps own only their image tag — manifests live in
      // bootstrap-scripts and are not regenerated. We patch the container
      // image directly and let K8s drive the rolling update.
      if (
        app.sourceType === ApplicationSourceType.RAW_MANIFEST &&
        app.systemProtected
      ) {
        await this.handleSystemAppImagePatch(
          withQueuedImage(appForManifests, deployType, pinnedImageRef),
          kubeconfig,
          operationId,
          opType,
          deployType,
          rollbackRevisionNumber,
          rollbackReason,
          startedAt,
          job.data,
        );
        return;
      }

      // Pre-deploy snapshot hook (opt-in per app)
      if (deployType !== 'initial' && !job.data.byCopy) {
        await this.runPreDeploySnapshotHook(app, operationId);
      }

      // Generate manifests
      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        15,
        OperationStep.APP_DEPLOY_GENERATE_MANIFESTS,
      );
      this.eventsGateway.emitOperationProgress(applicationId, {
        appId: applicationId,
        operationId,
        operationType: opType,
        percentage: 15,
        currentStep: 2,
        totalSteps: 5,
        message: 'Generating Kubernetes manifests...',
        timestamp: new Date(),
      });
      // For GIT_BUILD apps, ensure the ghcr.io pull secret exists in the app namespace
      let imagePullSecretName: string | undefined;
      this.logger.log(
        `Pull secret check: sourceType=${app.sourceType}, userId=${app.userId}, imageRef=${app.imageRef}`,
      );
      if (app.sourceType === ApplicationSourceType.GIT_BUILD && app.userId) {
        imagePullSecretName = await this.ensureGhcrPullSecret(kubeconfig, app);
        this.logger.log(
          `Pull secret result: ${imagePullSecretName ?? 'undefined (skipped or failed)'}`,
        );
      } else {
        this.logger.log('Pull secret skipped: not GIT_BUILD or no userId');
      }

      assertSecretReferences(
        appForManifests,
        await this.applicationsRepository.findNamespaceNeighbours(
          appForManifests.clusterId,
          appForManifests.k8sNamespace,
        ),
      );
      const manifests = this.manifestGenerator.generateForDockerImage(
        withGuestRuntime(
          area
            ? fitStackToArea(
                appForManifests,
                [
                  ...(await this.applicationsRepository.findAreaMembers(
                    appForManifests.clusterId,
                    appForManifests.k8sNamespace,
                  )),
                  ...(job.data.pendingSiblings ?? []),
                ],
                loadSandboxQuota(),
                await this.othersInArea(kubeconfig, appForManifests),
              )
            : withInstanceRuntime(appForManifests, instance),
        ),
        imagePullSecretName,
        deployType === 'rollback' ? undefined : pinnedImageRef,
      );
      this.logger.log(
        `Generated ${manifests.length} manifests for ${app.name}`,
      );

      // Persist the image actually rendered — not a stale app.imageRef, which
      // desyncs the row from the live Deployment and re-fires the build watcher.
      const deployedImageRef =
        (deployType === 'rollback' ? undefined : pinnedImageRef) ??
        appForManifests.imageRef ??
        (appForManifests.sourceConfig as DockerImageSourceConfig)?.imageRef;

      // Apply manifests
      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        30,
        OperationStep.APP_DEPLOY_APPLY_MANIFESTS,
      );
      this.eventsGateway.emitOperationProgress(applicationId, {
        appId: applicationId,
        operationId,
        operationType: opType,
        percentage: 30,
        currentStep: 3,
        totalSteps: 5,
        message: 'Applying manifests to cluster...',
        timestamp: new Date(),
      });

      await this.assertStillThere(applicationId);
      applied = { cluster, app };
      if (deployType !== 'initial') {
        await this.appResourcesRepository.deleteByApplicationId(applicationId);
      }
      await this.applyManifests(
        applicationId,
        app.k8sNamespace,
        manifests,
        kubeconfig,
      );
      await this.applyPooler(appForManifests, kubeconfig);
      await this.removeDroppedAutoscalers(app, manifests, kubeconfig);
      await this.assertStillThere(applicationId);

      // Open the deployment guard BEFORE waiting for readiness, so pod-level
      // crashes that happen during the wait (OOMKilled, CrashLoop, missing
      // secret, etc.) are captured even when waitForAllReady times out and
      // the deploy fails. Fire-and-forget — the guard self-closes after ~2min
      // or on critical diagnosis.
      if (this.deploymentGuard) {
        void this.deploymentGuard
          .open(app)
          .catch((err) =>
            this.logger.warn(
              `Deployment guard failed to open for ${app.slug}: ${err.message}`,
            ),
          );
      }

      // Wait for readiness
      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        60,
        OperationStep.APP_DEPLOY_WAIT_READY,
      );
      this.eventsGateway.emitOperationProgress(applicationId, {
        appId: applicationId,
        operationId,
        operationType: opType,
        percentage: 60,
        currentStep: 4,
        totalSteps: 5,
        message: 'Waiting for pods to be ready...',
        timestamp: new Date(),
      });
      const notYet = await this.waitForAllReady(kubeconfig, app, manifests, {
        restored: job.data.restored,
        onDownloading: (images) =>
          this.eventsGateway.emitOperationProgress(applicationId, {
            appId: applicationId,
            operationId,
            operationType: opType,
            percentage: 60,
            currentStep: 4,
            totalSteps: 5,
            message: `Still downloading ${images.join(', ')}: it is taking longer than usual`,
            timestamp: new Date(),
          }),
      });
      const settledStatus = notYet || ApplicationStatus.RUNNING;
      await this.assertStillThere(applicationId);
      if (!notYet) await this.refreshPooler(app);

      // An `exposure: public` application owes a public endpoint, and a deploy
      // that cannot mint one has not succeeded — so this runs before the
      // revision is written and the app is called RUNNING, and it is allowed to
      // throw: the catch below fails the operation with the reason, the road
      // every other phase failure already takes. The pods stay up; what changes
      // is the verdict.
      if (this.applicationSourceDeployService) {
        await this.applicationSourceDeployService.ensurePublicEndpoint(
          applicationId,
        );
      } else {
        this.logger.warn(
          `ensurePublicEndpoint(${applicationId}): ApplicationSourceDeployService not wired, skipping (likely a test harness)`,
        );
      }

      // Finalize — create revision snapshot
      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        90,
        OperationStep.APP_DEPLOY_FINALIZE,
      );
      this.eventsGateway.emitOperationProgress(applicationId, {
        appId: applicationId,
        operationId,
        operationType: opType,
        percentage: 90,
        currentStep: 5,
        totalSteps: 5,
        message: 'Finalizing deployment...',
        timestamp: new Date(),
      });

      const { promotedFrom, ...recorded } =
        (await this.revisionRecord?.of(appForManifests, {
          imageRef: deployedImageRef,
          buildId: job.data.buildId,
          promotedFrom: job.data.promotedFrom,
          rolledBackTo:
            deployType === 'rollback' ? rollbackRevisionNumber : undefined,
          kubeconfig,
        })) ?? {};
      const eventType =
        deployType === 'rollback' ? AppEventType.ROLLBACK : AppEventType.DEPLOY;
      const authorship = authorshipOf(job.data);
      const revision = await this.appRevisionsRepository.createRelease({
        applicationId,
        eventType,
        actor: authorship.actor,
        changeMetadata: {
          origin: authorship.origin,
          imageRef: deployedImageRef,
          isInitial: deployType === 'initial',
          rollbackFromRevision: rollbackRevisionNumber ?? null,
          ...(promotedFrom && { promotedFrom }),
        },
        imageRef: deployedImageRef,
        ...recorded,
        sourceConfigSnapshot: appForManifests.sourceConfig,
        envSnapshot: appForManifests.env,
        resourcesSnapshot: appForManifests.resources,
        replicas: appForManifests.replicas,
        status: settledStatus,
        deployedBy: authorship.deployedBy,
        operationId,
        k8sResourceHashes: this.buildResourceHashes(manifests),
        rollbackReason: rollbackReason || undefined,
      });
      const { revisionNumber } = revision;

      const settled = await this.applicationsRepository.updateUnlessDeleting(
        applicationId,
        {
          status: settledStatus,
          currentRevisionId: revision.id,
          lastDeployedAt: new Date(),
          imageRef: deployedImageRef,
          observedImageRef: deployedImageRef,
        },
      );
      if (!settled) throw new Error(DELETED_MEANWHILE);

      if (deployedImageRef) {
        await this.scheduledJobs
          ?.realignImage(applicationId, deployedImageRef)
          .catch((err: Error) =>
            this.logger.warn(
              `[deploy] schedules of ${applicationId} kept their image: ${err.message}`,
            ),
          );
      }

      await this.updateOperation(
        operationId,
        OperationStatus.COMPLETED,
        100,
        OperationStep.APP_DEPLOY_FINALIZE,
      );

      void this.revisionRecord?.holdImages(app);

      const finalImageRef = deployedImageRef;
      this.eventsGateway.emitOperationCompleted(applicationId, {
        appId: applicationId,
        operationId,
        operationType: opType,
        duration: Date.now() - startedAt,
        applicationStatus: settledStatus,
        revisionNumber,
        imageRef: finalImageRef,
        digest: recorded.imageDigest ?? this.extractDigest(finalImageRef),
        timestamp: new Date(),
      });

      this.logger.log(
        `Deploy completed for ${app.name}, revision: ${revisionNumber}`,
      );

      // For exposure=internal apps, auto-attach the InternalAppEndpoint and
      // trigger its reconciliation (Ingress with ForwardAuth + cert).
      await this.ensureInternalEndpoint(appForManifests);
      if (await this.applicationsRepository.isBeingDeleted(applicationId)) {
        await this.teardown.clearLate(cluster, app);
        return;
      }
      await this.queueClusterProtection(applicationId);

      // Trigger immediate reconciliation to confirm actual K8s state after deploy
      try {
        await this.reconciliationService.reconcileOne(applicationId);
      } catch (reconcileError) {
        // Non-blocking: reconciliation failure does not fail the deploy
        this.logger.warn(
          `Post-deploy reconciliation failed for ${app.name}: ${reconcileError.message}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Deploy failed for application ${applicationId}: ${error.message}`,
        error.stack,
      );

      // A deletion takes the ground from under a deploy, so whatever the deploy
      // tripped on, that is the reason; and what it had applied goes back.
      const deleted = await this.applicationsRepository
        .isBeingDeleted(applicationId)
        .catch(() => false);
      let reason: string = deleted ? DELETED_MEANWHILE : error.message;
      if (!deleted && isHeldBack(error)) reason = NEVER_QUEUED_MESSAGE;
      if (deleted && applied) {
        await this.teardown.clearLate(applied.cluster, applied.app);
      }
      await this.applicationsRepository.updateStatus(
        applicationId,
        ApplicationStatus.FAILED,
      );
      await this.updateOperation(
        operationId,
        OperationStatus.FAILED,
        undefined,
        undefined,
        reason,
      );

      this.eventsGateway.emitOperationFailed(applicationId, {
        appId: applicationId,
        operationId,
        operationType: opType,
        error: reason,
        attempt: job.attemptsMade,
        timestamp: new Date(),
      });
    }
  }

  private async finishOvertaken(
    operationId: string,
    app: ApplicationEntity,
    generation: number,
  ): Promise<void> {
    this.logger.log(
      `Deploy job for ${app.name} (${app.id}) superseded: job generation ` +
        `${generation} < desired ${app.desiredImageGeneration}; skipping.`,
    );
    await this.updateOperation(
      operationId,
      OperationStatus.COMPLETED,
      100,
      OperationStep.APP_DEPLOY_FINALIZE,
    );
  }

  private async assertStillThere(applicationId: string): Promise<void> {
    if (await this.applicationsRepository.isBeingDeleted(applicationId)) {
      throw new Error(DELETED_MEANWHILE);
    }
  }

  private async removeDroppedAutoscalers(
    app: ApplicationEntity,
    manifests: GeneratedManifest[],
    kubeconfig: string,
  ): Promise<void> {
    for (const dropped of droppedAutoscalers(app, manifests)) {
      const live = await this.kubernetesService
        .getResource(kubeconfig, dropped.kind, dropped.name, dropped.namespace)
        .catch(() => null);
      if (!live) continue;
      await this.kubernetesService.deleteResource(
        kubeconfig,
        dropped.kind,
        dropped.name,
        dropped.namespace,
      );
    }
  }

  private async handleSystemAppImagePatch(
    app: ApplicationEntity,
    kubeconfig: string,
    operationId: string,
    opType: OperationType,
    deployType: 'initial' | 'update' | 'rollback',
    rollbackRevisionNumber: number | undefined,
    rollbackReason: string | undefined,
    startedAt: number,
    asked: Pick<DeployApplicationJobData, 'origin' | 'requestedBy'> = {},
  ): Promise<void> {
    const authorship = authorshipOf(asked);
    const label = app.labels?.['app'] ?? app.slug;
    const def = findSystemAppByLabel(label);
    if (!def?.imageSource) {
      throw new Error(
        `System app ${app.name} (${label}) has no imageSource configured in the catalog — cannot patch image.`,
      );
    }
    if (!app.imageRef) {
      throw new Error(
        `System app ${app.name} has no imageRef set — nothing to deploy.`,
      );
    }

    const deploymentName =
      def.imageSource.deploymentName ??
      def.expectedResources.find(
        (r) => r.kind === ApplicationResourceKind.DEPLOYMENT,
      )?.name ??
      def.k8sAppLabel;

    await this.updateOperation(
      operationId,
      OperationStatus.IN_PROGRESS,
      40,
      OperationStep.APP_DEPLOY_APPLY_MANIFESTS,
    );
    this.eventsGateway.emitOperationProgress(app.id, {
      appId: app.id,
      operationId,
      operationType: opType,
      percentage: 40,
      currentStep: 2,
      totalSteps: 3,
      message: `Patching ${deploymentName}/${def.imageSource.containerName} → ${app.imageRef}`,
      timestamp: new Date(),
    });

    await this.kubernetesService.patchDeploymentContainerImage(
      kubeconfig,
      app.k8sNamespace,
      deploymentName,
      def.imageSource.containerName,
      app.imageRef,
    );

    this.eventsGateway.emitOperationProgress(app.id, {
      appId: app.id,
      operationId,
      operationType: opType,
      percentage: 60,
      currentStep: 3,
      totalSteps: 3,
      message: `Waiting for ${deploymentName} to roll out…`,
      timestamp: new Date(),
    });
    await this.kubernetesService.waitForReady(
      kubeconfig,
      'Deployment',
      deploymentName,
      app.k8sNamespace,
      this.deployConfig.getReadinessTimeoutMs(false),
    );

    await this.updateOperation(
      operationId,
      OperationStatus.IN_PROGRESS,
      90,
      OperationStep.APP_DEPLOY_FINALIZE,
    );

    const recorded = await this.revisionRecord?.of(app, {
      imageRef: app.imageRef,
      rolledBackTo:
        deployType === 'rollback' ? rollbackRevisionNumber : undefined,
      kubeconfig,
    });
    const eventType =
      deployType === 'rollback' ? AppEventType.ROLLBACK : AppEventType.DEPLOY;
    const revision = await this.appRevisionsRepository.createRelease({
      applicationId: app.id,
      eventType,
      actor: authorship.actor,
      changeMetadata: {
        origin: authorship.origin,
        imageRef: app.imageRef,
        isInitial: deployType === 'initial',
        rollbackFromRevision: rollbackRevisionNumber ?? null,
        strategy: 'system-app-image-patch',
      },
      imageRef: app.imageRef,
      ...recorded,
      sourceConfigSnapshot: app.sourceConfig,
      envSnapshot: app.env,
      resourcesSnapshot: app.resources,
      replicas: app.replicas,
      status: ApplicationStatus.RUNNING,
      deployedBy: authorship.deployedBy,
      operationId,
      k8sResourceHashes: {},
      rollbackReason: rollbackReason || undefined,
    });
    const { revisionNumber } = revision;

    await this.applicationsRepository.update(app.id, {
      status: ApplicationStatus.RUNNING,
      currentRevisionId: revision.id,
      lastDeployedAt: new Date(),
      imageRef: app.imageRef,
      observedImageRef: app.imageRef,
    });

    await this.recordRolledImage(operationId, app.imageRef);
    await this.updateOperation(
      operationId,
      OperationStatus.COMPLETED,
      100,
      OperationStep.APP_DEPLOY_FINALIZE,
    );

    this.eventsGateway.emitOperationCompleted(app.id, {
      appId: app.id,
      operationId,
      operationType: opType,
      duration: Date.now() - startedAt,
      applicationStatus: ApplicationStatus.RUNNING,
      revisionNumber,
      imageRef: app.imageRef,
      digest: recorded?.imageDigest ?? this.extractDigest(app.imageRef),
      timestamp: new Date(),
    });

    this.logger.log(
      `System app ${app.name} image patched to ${app.imageRef}, revision ${revisionNumber}`,
    );
  }

  /** In a temporary instance, the addresses of the components it uses are read again at each release. */
  private async withSettledAddresses(
    app: ApplicationEntity,
  ): Promise<ApplicationEntity> {
    if (!app?.stackInstanceId || !this.instanceReferences) return app;
    const { env, changed } = await this.instanceReferences.settle(app);
    if (!changed) return app;
    const settled = new Map(
      env.filter((e, i) => e !== app.env[i]).map((e) => [e.name, e]),
    );
    // The row may have been saved since it was read, and only the addresses
    // that moved are this release's to write.
    await this.applicationsRepository.changeEnv(app.id, (stored) =>
      stored.map((e) => {
        const to = settled.get(e.name);
        return to && isDeepStrictEqual(e.serviceRef, to.serviceRef)
          ? { ...e, value: to.value }
          : e;
      }),
    );
    return Object.assign(app, { env });
  }

  private async restoreFromRevision(
    app: ApplicationEntity,
    revisionNumber: number,
  ): Promise<ApplicationEntity> {
    const revision =
      await this.appRevisionsRepository.findByApplicationIdAndRevisionNumber(
        app.id,
        revisionNumber,
      );

    if (!revision) {
      throw new Error(`Revision ${revisionNumber} not found`);
    }

    // The connection URLs follow the pooler's current state, not the
    // revision's: a snapshot taken before the pooler took over carries the
    // direct address.
    const derived = (name: string) =>
      name === CONNECTION_URL_KEY || name === DIRECT_URL_KEY;
    // By content when it is known: the tag may have moved since.
    const imageRef = this.revisionRecord
      ? await this.revisionRecord.imageOf(app, revision)
      : revision.imageRef && pinnedTo(revision.imageRef, revision.imageDigest);
    const source = revision.sourceConfigSnapshot;
    await this.applicationsRepository.update(app.id, {
      sourceConfig:
        imageRef && source && 'imageRef' in source
          ? { ...source, imageRef }
          : source,
      env: [
        ...(revision.envSnapshot ?? []).filter((e) => !derived(e.name)),
        ...(app.env ?? []).filter((e) => derived(e.name)),
      ],
      resources: revision.resourcesSnapshot,
      replicas: revision.replicas || app.replicas,
      imageRef,
    });

    return this.applicationsRepository.findById(app.id);
  }

  /**
   * False when everything is ready. Otherwise the state it is left in, when
   * every workload was declared and starting is the app's own from here: some
   * replicas wait for a node with room, which scaling decides, or a database
   * is laying down its backup, which the restore that made it follows.
   */
  private async waitForAllReady(
    kubeconfig: string,
    app: ApplicationEntity,
    manifests: GeneratedManifest[],
    {
      restored,
      onDownloading,
    }: {
      restored?: boolean;
      onDownloading?: (images: string[]) => void;
    } = {},
  ): Promise<ApplicationStatus | false> {
    let notYet: ApplicationStatus | false = false;
    const download = {
      graceMs: this.deployConfig.getImageDownloadGraceMs(),
      onDownloading,
    };
    const waitableKinds = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);
    const hasVolumes = (app.volumes?.length ?? 0) > 0;
    const timeoutMs = this.deployConfig.getReadinessTimeoutMs(hasVolumes);

    for (const manifest of manifests) {
      if (waitableKinds.has(manifest.kind)) {
        this.logger.log(
          `Waiting for ${manifest.kind}/${manifest.name} to be ready (timeout ${timeoutMs}ms)...`,
        );
        try {
          await this.kubernetesService.waitForReady(
            kubeconfig,
            manifest.kind,
            manifest.name,
            app.k8sNamespace,
            timeoutMs,
            `flui-app-id=${app.id}`,
            download,
          );
        } catch (err) {
          if (err instanceof WaitingForRoomError) {
            notYet = ApplicationStatus.WAITING_FOR_ROOM;
          } else if (
            restored &&
            stillRestoring(
              await this.kubernetesService.listPodsByLabel(
                kubeconfig,
                app.k8sNamespace,
                `flui-app-id=${app.id}`,
              ),
              app.slug,
            )
          ) {
            notYet = ApplicationStatus.DEGRADED;
          } else throw err;
          this.logger.log(`[${app.id}] ${err.message} — declared, not failed`);
          continue;
        }

        // Update resource status to READY
        const resource = await this.appResourcesRepository.findByK8sIdentity(
          app.id,
          manifest.kind,
          manifest.name,
          app.k8sNamespace,
        );
        if (resource) {
          await this.appResourcesRepository.update(resource.id, {
            status: ApplicationResourceStatus.READY,
            reconciliationStatus: ReconciliationStatus.IN_SYNC,
            lastObservedAt: new Date(),
          });
        }
      }
    }
    return notYet;
  }

  @Process('delete-application')
  async handleDelete(job: Job<DeleteApplicationJobData>): Promise<void> {
    return this.teardown.handleDelete(job);
  }

  private async applyManifests(
    applicationId: string,
    namespace: string,
    manifests: Array<{
      yaml: string;
      kind: ApplicationResourceKind;
      name: string;
      apiVersion: string;
    }>,
    kubeconfig: string,
  ): Promise<void> {
    for (const manifest of manifests) {
      const specs = k8s.loadAllYaml(manifest.yaml);
      const specObj = (specs[0] as Record<string, unknown>) ?? {};
      const canonical =
        this.kubernetesService.buildLastAppliedConfiguration(specObj);
      const hash = crypto.createHash('sha256').update(canonical).digest('hex');
      // One row per resource: drop prior rows so the drift reconciler can't
      // re-apply a stale desiredManifest from an earlier deploy.
      await this.appResourcesRepository.deleteByK8sIdentity(
        applicationId,
        manifest.kind,
        manifest.name,
        namespace,
      );
      const resource = await this.appResourcesRepository.create({
        applicationId,
        kind: manifest.kind,
        name: manifest.name,
        namespace,
        apiVersion: manifest.apiVersion,
        status: ApplicationResourceStatus.PENDING,
        desiredHash: hash,
        desiredManifest: manifest.yaml,
        reconciliationStatus: ReconciliationStatus.PENDING,
      });
      try {
        await applyAppManifest(
          this.kubernetesService,
          kubeconfig,
          manifest.yaml,
          namespace,
        );
        await this.appResourcesRepository.update(resource.id, {
          status: ApplicationResourceStatus.APPLIED,
        });
      } catch (applyErr) {
        const message =
          applyErr instanceof Error ? applyErr.message : String(applyErr);
        await this.appResourcesRepository.update(resource.id, {
          status: ApplicationResourceStatus.FAILED,
          errorMessage: message.slice(0, 4000),
        });
        throw applyErr;
      }
    }
  }

  /**
   * The database's pooler rides every deploy of the database, apart from its
   * tracked resources. A pooler that cannot be applied does not fail the
   * database: the catalog install keeps the connection URL direct and says why.
   */
  private async applyPooler(
    app: ApplicationEntity,
    kubeconfig: string,
  ): Promise<void> {
    if (!app.pooler?.enabled) return;
    try {
      for (const m of poolerManifestsToApply(
        app,
        this.manifestGenerator.generatePooler(app),
      )) {
        if (m.kind === ApplicationResourceKind.ENDPOINT_SLICE) {
          await this.kubernetesService.applyManifest(kubeconfig, m.yaml);
        } else {
          await applyAppManifest(
            this.kubernetesService,
            kubeconfig,
            m.yaml,
            app.k8sNamespace,
          );
        }
      }
    } catch (err) {
      this.logger.warn(
        `Pooler of ${app.slug} not applied: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * The pooler's role and lookup function live in the database, so every deploy
   * of the database re-applies them: a change to either reaches existing
   * installs, not only new ones.
   */
  private async refreshPooler(app: ApplicationEntity): Promise<void> {
    if (!app.pooler?.enabled || !this.moduleRef) return;
    try {
      await this.moduleRef
        .get(DbPoolerService, { strict: false })
        .bringUp(app.id);
    } catch (err) {
      this.logger.warn(
        `Pooler of ${app.slug} not refreshed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Null when the area cannot be read: the share of the stack still bounds the application. */
  private async othersInArea(
    kubeconfig: string,
    app: ApplicationEntity,
  ): Promise<Footprint | null> {
    try {
      return areaInUse(
        await this.kubernetesService.listPodsByLabel(
          kubeconfig,
          app.k8sNamespace,
          `flui-app-id!=${app.id},${POOLER_OF_LABEL}!=${app.id}`,
        ),
      );
    } catch (err) {
      this.logger.warn(
        `Pods of area ${app.k8sNamespace} not read: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /** Returns the secret name, or undefined on failure: pulling is non-blocking. */
  private async ensureGhcrPullSecret(
    kubeconfig: string,
    app: ApplicationEntity,
  ): Promise<string | undefined> {
    return this.ghcrSecretRefresh.ensureSecretForApp(kubeconfig, app);
  }

  private extractDigest(imageRef: string | null | undefined): string | null {
    if (!imageRef) return null;
    const at = imageRef.lastIndexOf('@');
    if (at < 0) return null;
    const rest = imageRef.slice(at + 1);
    return /^sha256:[0-9a-f]{64}$/.test(rest) ? rest : null;
  }

  private buildResourceHashes(
    manifests: GeneratedManifest[],
  ): Record<string, string> {
    const hashes: Record<string, string> = {};
    for (const m of manifests) {
      const hash = crypto.createHash('sha256').update(m.yaml).digest('hex');
      hashes[`${m.kind}/${m.name}`] = hash;
    }
    return hashes;
  }

  /** What the deploy actually put on the cluster, which can differ from what it was asked for. */
  private async recordRolledImage(
    operationId: string,
    imageRef: string,
  ): Promise<void> {
    const op = await this.operationRepository.findOne({
      where: { id: operationId },
    });
    if (!op) return;
    op.metadata = { ...op.metadata, rolledImageRef: imageRef };
    await this.operationRepository.save(op);
  }

  private async updateOperation(
    operationId: string,
    status: OperationStatus,
    progress?: number,
    currentStep?: OperationStep,
    errorMessage?: string,
  ): Promise<void> {
    await writeOperationProgress(
      this.operationRepository,
      operationId,
      status,
      progress,
      currentStep,
      errorMessage,
    );
  }
}
