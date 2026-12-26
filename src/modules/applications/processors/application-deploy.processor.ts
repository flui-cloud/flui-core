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
} from '../services/application-deploy.service';
import { ApplicationEntity } from '../entities/application.entity';
import { WaitingForRoomError } from '../../infrastructure/shared/utils/waits-for-room.util';
import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { ApplicationResourceStatus } from '../enums/application-resource-status.enum';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { AppEventType, AppEventActorType } from '../enums/app-event-type.enum';
import { ApplicationEventsGateway } from '../gateway/application-events.gateway';
import { GhcrSecretRefreshService } from '../services/ghcr-secret-refresh.service';
import { DeploymentGuardService } from '../../scaling/services/deployment-guard.service';
import { DeployConfigService } from '../services/deploy-config.service';
import { ApplicationExposure } from '../enums/application-exposure.enum';
import { AppEndpointService } from '../../dns/services/app-endpoint.service';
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
import { assertSecretReferences } from '../utils/secret-reference.policy';
import { withGuestRuntime } from '../utils/guest-runtime';
import { SandboxTenantEntity } from '../../sandbox/entities/sandbox-tenant.entity';
import { areaRefusal, claimedAreaOf } from '../utils/guest-area';
import { areaInUse, fitStackToArea, Footprint } from '../utils/guest-area-fit';
import { loadSandboxQuota } from '../../sandbox/constants/sandbox-quota.manifest';
import {
  CONNECTION_URL_KEY,
  DIRECT_URL_KEY,
} from '../../attached-services/connection-url.core';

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

      // Generation fencing: a deploy enqueued for an older desired image has been
      // superseded by a newer setDesiredImage. Skip it rather than roll the app
      // back to a stale image — this is what makes concurrent deploys converge
      // instead of oscillating. (Jobs enqueued before generations existed carry
      // no generation and are never fenced.)
      const jobGeneration = job.data.generation;
      if (
        jobGeneration != null &&
        app.desiredImageGeneration != null &&
        jobGeneration < app.desiredImageGeneration
      ) {
        this.logger.log(
          `Deploy job for ${app.name} (${applicationId}) superseded: job generation ` +
            `${jobGeneration} < desired ${app.desiredImageGeneration}; skipping.`,
        );
        await this.updateOperation(
          operationId,
          OperationStatus.COMPLETED,
          100,
          OperationStep.APP_DEPLOY_FINALIZE,
        );
        return;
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
        appForManifests = await this.restoreFromRevision(
          app,
          rollbackRevisionNumber,
        );
      }

      const area = await claimedAreaOf(app, this.tenants);
      const outsideArea = areaRefusal(app, area);
      if (outsideArea) throw new Error(outsideArea);

      // Ensure target namespace exists (creates it on first deploy, no-op afterwards)
      await this.workloadNamespace.ensure(
        kubeconfig,
        app.k8sNamespace,
        {
          'flui.cloud/tier': 'user',
          ...(app.projectId ? { 'flui.cloud/project': app.projectId } : {}),
        },
        app.systemProtected ? undefined : app.clusterId,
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
        );
        return;
      }

      // Pre-deploy snapshot hook (opt-in per app)
      if (deployType !== 'initial') {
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
            : appForManifests,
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
      const waitingForRoom = await this.waitForAllReady(
        kubeconfig,
        app,
        manifests,
        (images) =>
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
      );
      const settledStatus = waitingForRoom
        ? ApplicationStatus.WAITING_FOR_ROOM
        : ApplicationStatus.RUNNING;
      if (!waitingForRoom) await this.refreshPooler(app);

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

      const revisionNumber =
        await this.appRevisionsRepository.getNextRevisionNumber(applicationId);
      const eventType =
        deployType === 'rollback' ? AppEventType.ROLLBACK : AppEventType.DEPLOY;
      const revision = await this.appRevisionsRepository.createAuditEvent({
        applicationId,
        eventType,
        actor: { type: AppEventActorType.SYSTEM, id: 'system' },
        changeMetadata: {
          imageRef: deployedImageRef,
          isInitial: deployType === 'initial',
          rollbackFromRevision: rollbackRevisionNumber ?? null,
        },
        revisionNumber,
        imageRef: deployedImageRef,
        sourceConfigSnapshot: appForManifests.sourceConfig,
        envSnapshot: appForManifests.env,
        resourcesSnapshot: appForManifests.resources,
        replicas: appForManifests.replicas,
        status: settledStatus,
        deployedBy: 'system',
        operationId,
        k8sResourceHashes: this.buildResourceHashes(manifests),
        rollbackReason: rollbackReason || undefined,
      });

      await this.applicationsRepository.update(applicationId, {
        status: settledStatus,
        currentRevisionId: revision.id,
        lastDeployedAt: new Date(),
        imageRef: deployedImageRef,
        observedImageRef: deployedImageRef,
      });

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

      const finalImageRef = deployedImageRef;
      this.eventsGateway.emitOperationCompleted(applicationId, {
        appId: applicationId,
        operationId,
        operationType: opType,
        duration: Date.now() - startedAt,
        applicationStatus: settledStatus,
        revisionNumber,
        imageRef: finalImageRef,
        digest: this.extractDigest(finalImageRef),
        timestamp: new Date(),
      });

      this.logger.log(
        `Deploy completed for ${app.name}, revision: ${revisionNumber}`,
      );

      // For exposure=internal apps, auto-attach the InternalAppEndpoint and
      // trigger its reconciliation (Ingress with ForwardAuth + cert).
      await this.ensureInternalEndpoint(appForManifests);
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

      await this.applicationsRepository.updateStatus(
        applicationId,
        ApplicationStatus.FAILED,
      );
      await this.updateOperation(
        operationId,
        OperationStatus.FAILED,
        undefined,
        undefined,
        error.message,
      );

      this.eventsGateway.emitOperationFailed(applicationId, {
        appId: applicationId,
        operationId,
        operationType: opType,
        error: error.message,
        attempt: job.attemptsMade,
        timestamp: new Date(),
      });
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
  ): Promise<void> {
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

    const revisionNumber =
      await this.appRevisionsRepository.getNextRevisionNumber(app.id);
    const eventType =
      deployType === 'rollback' ? AppEventType.ROLLBACK : AppEventType.DEPLOY;
    const revision = await this.appRevisionsRepository.createAuditEvent({
      applicationId: app.id,
      eventType,
      actor: { type: AppEventActorType.SYSTEM, id: 'system' },
      changeMetadata: {
        imageRef: app.imageRef,
        isInitial: deployType === 'initial',
        rollbackFromRevision: rollbackRevisionNumber ?? null,
        strategy: 'system-app-image-patch',
      },
      revisionNumber,
      imageRef: app.imageRef,
      sourceConfigSnapshot: app.sourceConfig,
      envSnapshot: app.env,
      resourcesSnapshot: app.resources,
      replicas: app.replicas,
      status: ApplicationStatus.RUNNING,
      deployedBy: 'system',
      operationId,
      k8sResourceHashes: {},
      rollbackReason: rollbackReason || undefined,
    });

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
      digest: this.extractDigest(app.imageRef),
      timestamp: new Date(),
    });

    this.logger.log(
      `System app ${app.name} image patched to ${app.imageRef}, revision ${revisionNumber}`,
    );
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
    await this.applicationsRepository.update(app.id, {
      sourceConfig: revision.sourceConfigSnapshot,
      env: [
        ...(revision.envSnapshot ?? []).filter((e) => !derived(e.name)),
        ...(app.env ?? []).filter((e) => derived(e.name)),
      ],
      resources: revision.resourcesSnapshot,
      replicas: revision.replicas || app.replicas,
      imageRef: revision.imageRef,
    });

    return this.applicationsRepository.findById(app.id);
  }

  /**
   * True when every workload was declared and some replicas wait for a node
   * with room: the install is done, and starting is the app's own state from
   * here — scaling decides when a node arrives, not a timeout.
   */
  private async waitForAllReady(
    kubeconfig: string,
    app: ApplicationEntity,
    manifests: GeneratedManifest[],
    onDownloading?: (images: string[]) => void,
  ): Promise<boolean> {
    let waitingForRoom = false;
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
          if (!(err instanceof WaitingForRoomError)) throw err;
          this.logger.log(`[${app.id}] ${err.message} — declared, not failed`);
          waitingForRoom = true;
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
    return waitingForRoom;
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
