import {
  Injectable,
  Inject,
  Logger,
  forwardRef,
  Optional,
} from '@nestjs/common';
import { Job, Queue } from 'bull';
import { InjectQueue } from '@nestjs/bull';
import { ModuleRef } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { isLeaving } from '../services/release-gate.core';
import { AppRevisionsRepository } from '../repositories/app-revisions.repository';
import { AppResourcesRepository } from '../repositories/app-resources.repository';
import {
  DELETE_JOB_OPTIONS,
  DeleteApplicationJobData,
} from '../services/application-deploy.service';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationStatus } from '../enums/application-status.enum';
import { AppEventType, AppEventActorType } from '../enums/app-event-type.enum';
import { ApplicationEventsGateway } from '../gateway/application-events.gateway';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity'; // used via EntityManager only
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { AppEndpointReconciliationService } from '../../dns/services/app-endpoint-reconciliation.service';
import { ApplicationResourceKind } from '../enums/application-resource-kind.enum';
import { AppResourceEntity } from '../entities/app-resource.entity';
import { ApplicationVolumeClaimsService } from '../services/application-volume-claims.service';
import { writeOperationProgress } from './operation-progress.util';
import { BackupPolicyEntity } from '../../backups/entities/backup-policy.entity';
import {
  SOURCE_DELETED,
  closePoliciesOfDeletedApplication,
} from '../../backups/utils/deleted-application-backups.util';
import { BackupAlertService } from '../../backups/services/backup-alert.service';
import { liveBundleSiblings } from '../utils/bundle-siblings.util';
import { describeError } from '../../shared/utils/error.util';
import { sweepPoolerObjects } from '../utils/pooler-sweep';
import { FluiRegistryPublisherService } from '../../flui-registry/services/flui-registry-publisher.service';
import { beyondReach } from '../../infrastructure/clusters/utils/cluster-lifecycle.util';
import { apiVersionForKind } from '../../infrastructure/shared/utils/kube-api-version.util';
import { isOperationCancelled } from '../../infrastructure/operations/helpers/operation-cancellation.helper';
import { EndpointStillServedError } from '../../dns/utils/endpoint-still-served.error';
import { APP_ID_LABEL, appRemains } from '../utils/app-remains';
import { withDnsLeft } from '../utils/dns-left';
import { dropFinishedDataJobs } from '../utils/finished-data-jobs';
import {
  REMOVAL_UNREACHABLE,
  UNREACHABLE_PASSES,
  claimsIn,
  describeRemains,
  removalPassDelayMs,
} from '../utils/removal-pass';
import {
  installsTakenBy,
  servicesTakenBy,
  whyItStays,
} from '../utils/services-taken.util';
import {
  ATTACHED_SERVICES_PORT,
  AttachedServicesPort,
} from '../interfaces/attached-services.port';

/**
 * Everything the application queue does when an application goes away:
 * the `delete-application` job body, the label sweep that catches what the
 * tracked-resource loop missed, and the sandbox volume-claim sweep.
 *
 * A deletion is finished only when a reading of the cluster finds nothing of
 * the application. Until then the row stays, reads "deleting", and the job
 * comes back.
 */
@Injectable()
export class ApplicationTeardownService {
  private readonly logger = new Logger(ApplicationTeardownService.name);

  constructor(
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operationRepository: Repository<InfrastructureOperationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly catalogInstallRepository: Repository<CatalogInstallEntity>,
    @InjectRepository(BackupPolicyEntity)
    private readonly backupPolicies: Repository<BackupPolicyEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applicationEntities: Repository<ApplicationEntity>,
    private readonly kubernetesService: KubernetesService,
    private readonly encryptionService: EncryptionService,
    private readonly applicationsRepository: ApplicationsRepository,
    private readonly appRevisionsRepository: AppRevisionsRepository,
    private readonly appResourcesRepository: AppResourcesRepository,
    private readonly eventsGateway: ApplicationEventsGateway,
    private readonly volumeClaims: ApplicationVolumeClaimsService,
    private readonly registry: FluiRegistryPublisherService,
    @Optional()
    @Inject(forwardRef(() => AppEndpointReconciliationService))
    private readonly appEndpointReconciliationService?: AppEndpointReconciliationService,
    @InjectQueue('application-deploy')
    private readonly deployQueue?: Queue,
    @Optional()
    @Inject(ATTACHED_SERVICES_PORT)
    private readonly attachedServices?: AttachedServicesPort,
    @Optional() private readonly modules?: ModuleRef,
  ) {}

  async handleDelete(job: Job<DeleteApplicationJobData>): Promise<void> {
    const { operationId, applicationId } = job.data;
    const startedAt = Date.now();
    const again = !!job.data.pass || !!job.data.resumed;

    this.logger.log(
      `[DELETE] Processor picked up job id=${job.id} name=${job.name} attempt=${job.attemptsMade + 1} op=${operationId} app=${applicationId}`,
    );

    try {
      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        again ? undefined : 0,
        again ? undefined : OperationStep.APP_DELETE_INIT,
      );
      if (!again) {
        this.reportProgress(job.data, 0, 1, 'Initializing deletion...');
      }

      const app = await this.applicationsRepository.findById(applicationId);

      // Idempotency: if app is already fully deleted, mark operation complete and exit
      if (!app) {
        this.logger.warn(
          `Application ${applicationId} not found (already deleted) — marking operation complete`,
        );
        await this.complete(job.data, startedAt);
        return;
      }

      if (!isLeaving(app.status)) {
        await this.letGo(job.data, app);
        return;
      }

      const cluster = await this.clusterRepository.findOne({
        where: { id: app.clusterId },
      });

      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        again ? undefined : 30,
        OperationStep.APP_DELETE_K8S_RESOURCES,
      );
      if (!again) {
        this.reportProgress(job.data, 30, 2, 'Removing the application...');
      }

      const gone = beyondReach(cluster);
      if (gone) {
        this.logger.log(
          `[DELETE] ${app.name}: its cluster is ${cluster?.status ?? 'no longer registered'}, nothing left to remove there`,
        );
      } else {
        const remains = await this.clearFromCluster(cluster, app);
        if (remains.length) {
          this.logger.log(
            `[DELETE] ${app.name} pass ${job.data.pass ?? 0}: still there ${remains.join(', ')}`,
          );
          await this.stayOpen(job.data, describeRemains(remains), true);
          return;
        }
      }

      const served = await this.removeEndpoints(app, gone);
      if (served.length) {
        await this.stayOpen(
          job.data,
          `Still answering at ${served.join(', ')}. Flui keeps trying until nothing is left.`,
          true,
        );
        return;
      }

      await this.updateOperation(
        operationId,
        OperationStatus.IN_PROGRESS,
        90,
        OperationStep.APP_DELETE_FINALIZE,
      );
      this.reportProgress(job.data, 90, 3, 'Finalizing deletion...');

      if (!(await this.applicationsRepository.isBeingDeleted(app.id))) {
        await this.letGo(job.data, app);
        return;
      }
      await this.removeServices(job.data);
      await this.forget(app);
      await this.complete(job.data, startedAt);
      this.logger.log(
        `Delete completed for application ${app.name} (${applicationId})`,
      );
    } catch (error) {
      if (isOperationCancelled(error)) {
        await this.applicationsRepository.abandonDeletion(applicationId);
        const outcome = await this.explainStop(operationId);
        this.eventsGateway.emitOperationFailed(applicationId, {
          appId: applicationId,
          operationId,
          operationType: 'delete',
          error: outcome,
          attempt: job.attemptsMade,
          timestamp: new Date(),
        });
        return;
      }
      this.logger.error(
        `Delete of application ${applicationId} not finished: ${describeError(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      await this.stayOpen(
        job.data,
        REMOVAL_UNREACHABLE,
        !job.data.resumed && (job.data.pass ?? 0) < UNREACHABLE_PASSES,
      );
    }
  }

  /**
   * Something took the application out of its deletion while this was going
   * on. What goes last, its databases and its record, is left alone.
   */
  private async letGo(
    data: DeleteApplicationJobData,
    app: ApplicationEntity,
  ): Promise<void> {
    const outcome =
      `${app.name} is no longer marked for deletion, so its removal was stopped. ` +
      'Parts of it may be gone already. Delete it again to finish.';
    this.logger.warn(`[DELETE] ${app.id}: ${outcome}`);
    await this.operationRepository.update(data.operationId, {
      status: OperationStatus.FAILED,
      errorMessage: outcome,
      completedAt: new Date(),
    });
    this.eventsGateway.emitOperationFailed(data.applicationId, {
      appId: data.applicationId,
      operationId: data.operationId,
      operationType: 'delete',
      error: outcome,
      attempt: 0,
      timestamp: new Date(),
    });
  }

  /**
   * The databases go last, when nothing is left that could be given back by
   * stopping the deletion. Only those the operation recorded when it was
   * confirmed; what stays is written on it too.
   */
  private async removeServices(data: DeleteApplicationJobData): Promise<void> {
    if (!this.attachedServices) return;
    const { operationId } = data;
    const operation = await this.operationRepository.findOne({
      where: { id: operationId },
    });
    const confirmed = installsTakenBy(operation);
    if (confirmed.length) {
      await this.operationRepository.update(operationId, {
        metadata: { ...operation.metadata, servicesGoing: true } as never,
      });
    }
    const left = await this.attachedServices.detachAll(
      data.applicationId,
      confirmed,
      data.userId,
    );
    if (left.length) {
      await this.operationRepository.update(operationId, {
        metadata: {
          ...operation.metadata,
          servicesGoing: true,
          servicesLeft: left.map(whyItStays),
        } as never,
      });
    }
  }

  /** What a deletion somebody stopped has already done, written on its operation. */
  private async explainStop(operationId: string): Promise<string> {
    const operation = await this.operationRepository.findOne({
      where: { id: operationId },
    });
    const services = servicesTakenBy(operation).map((s) => `"${s.name}"`);
    const parts = [
      'Stopped on request. Parts of the application may be gone already: deploy it again to bring it back, or delete it again.',
    ];
    if (services.length) {
      parts.push(
        operation.metadata?.servicesGoing
          ? `Its databases and services were already being removed: ${services.join(', ')}. They do not come back.`
          : 'Its databases were not touched.',
      );
    }
    const outcome = parts.join(' ');
    await this.operationRepository.update(operationId, {
      errorMessage: outcome,
    });
    return outcome;
  }

  /**
   * Takes back what a deploy put on the cluster after the deletion was asked
   * for. The deletion may be over already, so nothing else would.
   */
  async clearLate(
    cluster: ClusterEntity,
    app: ApplicationEntity,
  ): Promise<void> {
    try {
      const remains = await this.clearFromCluster(cluster, app);
      await this.removeEndpoints(app, false);
      this.logger.log(
        `[DELETE] ${app.name}: a deploy that ended after the deletion was taken back${
          remains.length ? `, still going: ${remains.join(', ')}` : ''
        }`,
      );
    } catch (err) {
      this.logger.error(
        `[DELETE] ${app.name}: a deploy that ended after the deletion could not be taken back: ${describeError(err)}`,
      );
    }
  }

  /**
   * One pass over an application's objects: ask for each to go, then read the
   * cluster. Answers with what is still there, and throws when the cluster
   * could not be read, so only an empty answer means the application is gone.
   */
  async clearFromCluster(
    cluster: ClusterEntity,
    app: ApplicationEntity,
  ): Promise<string[]> {
    const recorded = await this.appResourcesRepository.findByApplicationId(
      app.id,
    );
    if (!cluster.kubeconfigEncrypted) {
      if (!recorded.length && !app.lastDeployedAt) return [];
      throw new Error(`no credentials for cluster ${cluster.id}`);
    }
    const kubeconfig = this.encryptionService.decrypt(
      cluster.kubeconfigEncrypted,
    );
    const resources = [
      ...recorded,
      ...(await this.recordUntrackedSets(kubeconfig, app, recorded)),
    ];
    const failedDeletes: AppResourceEntity[] = [];
    for (const resource of resources) {
      try {
        await this.kubernetesService.deleteResource(
          kubeconfig,
          resource.kind,
          resource.name,
          resource.namespace,
        );
      } catch (err) {
        this.logger.warn(
          `Failed to delete K8s resource ${resource.kind}/${resource.name}: ${err.message}`,
        );
        failedDeletes.push(resource);
      }
    }

    // The label sweep catches what was created outside the tracking (hooks,
    // sidecars) and what the loop above failed on.
    await this.sweepOrphanResources(kubeconfig, app, failedDeletes, resources);
    await this.sweepPooler(kubeconfig, app);

    const remains = await appRemains(
      { kubernetes: this.kubernetesService, volumeClaims: this.volumeClaims },
      kubeconfig,
      app,
      resources,
      ApplicationTeardownService.SWEEPABLE_KINDS,
    );
    if (!remains.length) {
      await this.appResourcesRepository.deleteByApplicationId(app.id);
    }
    try {
      await dropFinishedDataJobs(
        this.kubernetesService,
        kubeconfig,
        app.k8sNamespace,
        claimsIn(remains),
      );
    } catch (err) {
      this.logger.warn(
        `The jobs that hold the volumes of ${app.name} are left for the next pass: ${describeError(err)}`,
      );
    }
    return remains;
  }

  /**
   * A stateful workload Flui never recorded is recorded before it goes: its
   * volumes are found by its name, and a later pass could no longer read it.
   */
  private async recordUntrackedSets(
    kubeconfig: string,
    app: ApplicationEntity,
    recorded: AppResourceEntity[],
  ): Promise<AppResourceEntity[]> {
    const kind = ApplicationResourceKind.STATEFUL_SET;
    const known = new Set(
      recorded.filter((r) => r.kind === kind).map((r) => r.name),
    );
    const live = await this.kubernetesService.listResourcesOrThrow(
      kubeconfig,
      kind,
      `${APP_ID_LABEL}=${app.id}`,
      app.k8sNamespace,
    );
    const added: AppResourceEntity[] = [];
    for (const item of live) {
      const name = item?.metadata?.name as string | undefined;
      if (!name || known.has(name)) continue;
      const row = {
        applicationId: app.id,
        kind,
        name,
        namespace: app.k8sNamespace,
        apiVersion: apiVersionForKind(kind),
      };
      await this.appResourcesRepository.create(row);
      added.push(row as AppResourceEntity);
    }
    return added;
  }

  /**
   * Takes the application's addresses away: route, certificate, DNS record,
   * then the row, which would otherwise keep the name taken. An address the
   * cluster may still serve keeps its row and is returned. A DNS record its
   * provider refuses to remove does not hold the deletion: that credential may
   * never work again. In a temporary instance its name is written down first,
   * for the removal of the instance to find.
   */
  private async removeEndpoints(
    app: ApplicationEntity,
    clusterGone: boolean,
  ): Promise<string[]> {
    const { id: applicationId, stackInstanceId } = app;
    const served: string[] = [];
    const dnsLeft: string[] = [];
    const endpoints = await this.clusterRepository.manager.find(
      AppEndpointEntity,
      { where: { applicationId } },
    );
    this.logger.log(
      `[DELETE] Found ${endpoints.length} endpoint(s) for application ${applicationId}`,
    );
    for (const endpoint of endpoints) {
      try {
        if (this.appEndpointReconciliationService) {
          await this.appEndpointReconciliationService.deleteEndpointResources(
            endpoint.id,
            {
              mustClear: !clusterGone,
              ...(stackInstanceId ? { onlyOwnDns: true } : {}),
            },
          );
        } else {
          this.logger.warn(
            `[DELETE] reconciliation service unavailable — removing endpoint DB row only (no K8s/DNS cleanup)`,
          );
        }
      } catch (err) {
        this.logger.warn(
          `[DELETE] deleteEndpointResources failed for ${endpoint.id}: ${describeError(err)}`,
        );
        if (err instanceof EndpointStillServedError) {
          served.push(endpoint.fqdn);
          continue;
        }
        if (stackInstanceId) {
          dnsLeft.push(endpoint.fqdn);
          await this.applicationsRepository.update(applicationId, {
            metadata: withDnsLeft(app.metadata, dnsLeft),
          });
        }
      }
      await this.clusterRepository.manager
        .remove(AppEndpointEntity, endpoint)
        .catch((err) =>
          this.logger.warn(
            `[DELETE] endpoint DB remove failed for ${endpoint.id}: ${err.message}`,
          ),
        );
      this.logger.log(
        `[DELETE] Endpoint ${endpoint.id} (${endpoint.fqdn}) removed`,
      );
    }
    return served;
  }

  /**
   * Everything Flui keeps about an application that is no longer anywhere.
   * The row goes last: a pass interrupted here is run again in full.
   */
  private async forget(app: ApplicationEntity): Promise<void> {
    await this.registry
      .forgetApplication(app)
      .catch((err: unknown) =>
        this.logger.warn(
          `[DELETE] registry credentials of ${app.id} left: ${describeError(err)}`,
        ),
      );
    await closePoliciesOfDeletedApplication(
      this.backupPolicies,
      app,
      new Date(),
      async (policy) =>
        this.modules
          ?.get(BackupAlertService, { strict: false })
          .policyStopped(policy, SOURCE_DELETED),
    ).catch((err: unknown) =>
      this.logger.warn(
        `[DELETE] backup policies of ${app.id} left as they were: ${describeError(err)}`,
      ),
    );
    await this.leaveInstall(app);
    await this.appRevisionsRepository.createAuditEvent({
      applicationId: app.id,
      eventType: AppEventType.DELETE,
      actor: { type: AppEventActorType.SYSTEM, id: 'system' },
      changeMetadata: { clusterId: app.clusterId },
    });
    await this.applicationsRepository.softDelete(app.id);
  }

  /**
   * Keeps the catalog install in step with its applications: one component
   * short while others run, uninstalled with its last one. An uninstall in
   * progress closes the install itself, once its dependencies are gone too.
   */
  private async leaveInstall(app: ApplicationEntity): Promise<void> {
    const catalogInstallId = app.metadata?.catalogInstallId;
    if (!catalogInstallId) return;
    const bundle = await liveBundleSiblings(
      this.applicationEntities,
      this.catalogInstallRepository,
      app,
    ).catch(() => null);
    if (bundle?.install.status === CatalogInstallStatus.UNINSTALLING) return;
    if (bundle?.siblings.length) {
      // The rest of the bundle is still running: it stays a bundle, one
      // component short, instead of disappearing from the lists while its
      // database keeps running unseen.
      await this.catalogInstallRepository
        .update(bundle.install.id, {
          applicationIds: bundle.install.applicationIds.filter(
            (id) => id !== app.id,
          ),
        })
        .catch((err: unknown) =>
          this.logger.warn(
            `[DELETE] could not drop ${app.id} from install ${bundle.install.id}: ${describeError(err)}`,
          ),
        );
      return;
    }
    try {
      await this.catalogInstallRepository.update(
        {
          id: catalogInstallId,
          deletedAt: IsNull(),
          status: Not(CatalogInstallStatus.UNINSTALLING),
        },
        {
          status: CatalogInstallStatus.UNINSTALLED,
          deletedAt: new Date(),
        },
      );
      this.logger.log(
        `Cascaded delete to catalog install ${catalogInstallId} (app ${app.id})`,
      );
    } catch (err) {
      // Don't fail the app delete if the cascade update fails: an install row
      // left behind is a cosmetic issue that can be reconciled later.
      this.logger.warn(
        `Cascade to catalog install ${catalogInstallId} failed: ${describeError(err)}`,
      );
    }
  }

  /**
   * The deletion goes on: the application keeps reading "deleting", the
   * operation says why, and another pass follows, soon or at the next
   * periodic check.
   */
  private async stayOpen(
    data: DeleteApplicationJobData,
    reason: string,
    quickly: boolean,
  ): Promise<void> {
    await this.updateOperation(
      data.operationId,
      OperationStatus.IN_PROGRESS,
      60,
      OperationStep.APP_DELETE_K8S_RESOURCES,
      reason,
    );
    this.reportProgress(data, 60, 2, reason);
    const pass = data.pass ?? 0;
    const delay = quickly ? removalPassDelayMs(pass) : null;
    if (delay === null) return;
    await this.deployQueue.add(
      'delete-application',
      { ...data, pass: pass + 1 },
      { ...DELETE_JOB_OPTIONS, delay },
    );
  }

  private async complete(
    data: DeleteApplicationJobData,
    startedAt: number,
  ): Promise<void> {
    await this.updateOperation(
      data.operationId,
      OperationStatus.COMPLETED,
      100,
      OperationStep.APP_DELETE_FINALIZE,
    );
    // The reason a previous pass left is not true of a finished deletion.
    await this.operationRepository.update(
      { id: data.operationId, status: OperationStatus.COMPLETED },
      { errorMessage: null },
    );
    this.eventsGateway.emitOperationCompleted(data.applicationId, {
      appId: data.applicationId,
      operationId: data.operationId,
      operationType: 'delete',
      duration: Date.now() - startedAt,
      applicationStatus: ApplicationStatus.DELETED,
      timestamp: new Date(),
    });
  }

  private reportProgress(
    data: DeleteApplicationJobData,
    percentage: number,
    currentStep: number,
    message: string,
  ): void {
    this.eventsGateway.emitOperationProgress(data.applicationId, {
      appId: data.applicationId,
      operationId: data.operationId,
      operationType: 'delete',
      percentage,
      currentStep,
      totalSteps: 3,
      message,
      timestamp: new Date(),
    });
  }

  /** The pooler of a database is not among its tracked resources, so it goes by its own label. */
  private async sweepPooler(
    kubeconfig: string,
    app: ApplicationEntity,
  ): Promise<void> {
    const swept = await sweepPoolerObjects(
      this.kubernetesService,
      kubeconfig,
      app.k8sNamespace,
      app.id,
    );
    for (const f of swept.failed) {
      this.logger.error(
        `[DELETE] pooler sweep failed to delete ${f.object} in ${app.k8sNamespace}: ${f.error}`,
      );
    }
    if (swept.deleted.length) {
      this.logger.log(
        `[DELETE] pooler of ${app.slug}: ${swept.deleted.length} object(s) removed`,
      );
    }
  }

  private static readonly SWEEPABLE_KINDS: ApplicationResourceKind[] = [
    ApplicationResourceKind.DEPLOYMENT,
    ApplicationResourceKind.STATEFUL_SET,
    ApplicationResourceKind.DAEMON_SET,
    ApplicationResourceKind.SERVICE,
    ApplicationResourceKind.INGRESS,
    ApplicationResourceKind.INGRESS_ROUTE,
    ApplicationResourceKind.CONFIG_MAP,
    ApplicationResourceKind.SECRET,
    ApplicationResourceKind.PERSISTENT_VOLUME_CLAIM,
    ApplicationResourceKind.HORIZONTAL_POD_AUTOSCALER,
    ApplicationResourceKind.CERTIFICATE,
    ApplicationResourceKind.JOB,
    ApplicationResourceKind.CRON_JOB,
  ];

  private async sweepOrphanResources(
    kubeconfig: string,
    app: ApplicationEntity,
    failedFromTracking: AppResourceEntity[],
    trackedAtStart: AppResourceEntity[] = [],
  ): Promise<void> {
    const namespace = app.k8sNamespace;
    const labelSelector = `flui-app-id=${app.id}`;

    const failedByKind = new Map<string, Set<string>>();
    for (const r of failedFromTracking) {
      const failed = failedByKind.get(r.kind) ?? new Set<string>();
      failedByKind.set(r.kind, failed.add(r.name));
    }

    let totalDeleted = 0;
    let totalFailed = 0;

    // Seeded from what was tracked *before* the loop above deleted it, not
    // from what the label listing still finds: a StatefulSet that was removed
    // successfully is no longer live and no longer failed, so reading it off
    // the sweep alone left this empty every time the delete went well — which
    // is every time that matters. The listing still adds the sets Flui never
    // recorded, so both sources are kept.
    const statefulSetNames = new Set<string>(
      trackedAtStart
        .filter((r) => r.kind === ApplicationResourceKind.STATEFUL_SET)
        .map((r) => r.name),
    );
    for (const kind of ApplicationTeardownService.SWEEPABLE_KINDS) {
      const liveNames = await this.listSweepableNames(
        kubeconfig,
        kind,
        namespace,
        labelSelector,
        app,
      );
      const targets = new Set<string>([
        ...(failedByKind.get(kind) ?? []),
        ...liveNames,
      ]);
      if (kind === ApplicationResourceKind.STATEFUL_SET) {
        for (const name of targets) statefulSetNames.add(name);
      }
      const swept = await this.deleteSweepTargets(
        kubeconfig,
        kind,
        targets,
        namespace,
      );
      totalDeleted += swept.deleted;
      totalFailed += swept.failed;
    }

    if (totalDeleted > 0 || totalFailed > 0) {
      this.logger.log(
        `[DELETE] sweep complete for app ${app.slug}: ${totalDeleted} deleted, ${totalFailed} failed`,
      );
    }

    await this.sweepVolumeClaims(
      kubeconfig,
      app,
      statefulSetNames,
      new Set(
        trackedAtStart
          .filter(
            (r) => r.kind === ApplicationResourceKind.PERSISTENT_VOLUME_CLAIM,
          )
          .map((r) => r.name),
      ),
    );
  }

  private async listSweepableNames(
    kubeconfig: string,
    kind: ApplicationResourceKind,
    namespace: string,
    labelSelector: string,
    app: ApplicationEntity,
  ): Promise<string[]> {
    try {
      const items = await this.kubernetesService.listResourcesByLabel(
        kubeconfig,
        kind,
        namespace,
        labelSelector,
      );
      return items
        .map((i: any) => i?.metadata?.name as string)
        .filter((n) => !!n);
    } catch (err) {
      this.logger.warn(
        `[DELETE] sweep list ${kind} failed for app ${app.slug}: ${err.message}`,
      );
      return [];
    }
  }

  private async deleteSweepTargets(
    kubeconfig: string,
    kind: ApplicationResourceKind,
    targets: Set<string>,
    namespace: string,
  ): Promise<{ deleted: number; failed: number }> {
    let deleted = 0;
    let failed = 0;
    for (const name of targets) {
      try {
        await this.kubernetesService.deleteResource(
          kubeconfig,
          kind,
          name,
          namespace,
        );
        deleted++;
      } catch (err) {
        failed++;
        this.logger.error(
          `[DELETE] sweep failed to delete ${kind}/${name} in ${namespace}: ${err.message}`,
        );
      }
    }
    return { deleted, failed };
  }

  /**
   * The claims a StatefulSet made from its `volumeClaimTemplates`.
   *
   * Kubernetes creates them, so Flui never records them as an
   * AppResourceEntity; and it labels them from the set's *selector*, which is
   * `app=<name>` and not `flui-app-id`, so the label sweep above cannot see
   * them either. Verified on the live instance — a catalog install removed
   * through the product left 10Gi bound in the tenant's namespace with nothing
   * running.
   *
   * Applies to every namespace, not only sandbox tenancies. Decision 49
   * settled that the survival of the volume was never a policy: no
   * `persistentVolumeClaimRetentionPolicy` was ever written anywhere in this
   * project, so what looked like a choice was the Kubernetes default arriving
   * unasked. Sets that Flui writes now declare `whenDeleted: Delete` on the
   * manifest and never reach here; this sweep is what catches the ones that
   * come from catalog charts, which Flui does not write.
   *
   * It is irreversible, which is why the removal preview
   * (`GET /applications/:id/removal-preview`) reads the SAME attribution: what
   * a person is told they will lose is what this then takes.
   */
  private async sweepVolumeClaims(
    kubeconfig: string,
    app: ApplicationEntity,
    statefulSetNames: Set<string>,
    trackedClaimNames: Set<string>,
  ): Promise<void> {
    if (statefulSetNames.size === 0) return;

    const claims = await this.volumeClaims.listForApplication(kubeconfig, app, {
      statefulSetNames,
      trackedNames: trackedClaimNames,
    });
    const fromTemplates = claims.filter(
      (c) => c.attributedBy === 'volume-claim-template',
    );

    for (const claim of fromTemplates) {
      try {
        await this.kubernetesService.deleteResource(
          kubeconfig,
          ApplicationResourceKind.PERSISTENT_VOLUME_CLAIM,
          claim.name,
          claim.namespace,
        );
        this.logger.log(
          `[DELETE] volume-claim sweep removed ${claim.name} (${claim.requested ?? 'size unknown'}) in ${claim.namespace}`,
        );
      } catch (err) {
        this.logger.error(
          `[DELETE] volume-claim sweep failed on ${claim.name} in ${claim.namespace}: ${err.message}`,
        );
      }
    }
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
