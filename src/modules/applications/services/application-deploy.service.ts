import {
  Injectable,
  Logger,
  Optional,
  BadRequestException,
  NotFoundException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectQueue } from '@nestjs/bull';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, IsNull, Not, Repository, In } from 'typeorm';
import { Queue } from 'bull';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
  OperationStep,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { ApplicationService } from './application.service';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { beyondReach } from '../../infrastructure/clusters/utils/cluster-lifecycle.util';
import { ApplicationEntity } from '../entities/application.entity';
import { AppRevisionEntity } from '../entities/app-revision.entity';
import { AppRevisionsRepository } from '../repositories/app-revisions.repository';
import { digestIn, pinnedTo } from '../utils/image-digest.util';
import { RollbackScope, rollbackScope } from './revision-configuration.core';
import { RevisionRecordService } from './revision-record.service';
import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { PromotedFrom } from '../interfaces/promoted-from.interface';
import {
  GitBuildSourceConfig,
  ApplicationSourceConfig,
} from '../interfaces/source-config.interface';
import { DeployApplicationDto } from '../dto/deploy-application.dto';
import { RollbackApplicationDto } from '../dto/rollback-application.dto';
import { CreateApplicationDto } from '../dto/create-application.dto';
import { CreateApplicationResponseDto } from '../dto/application-response.dto';
import { AppEventType, AppEventActorType } from '../enums/app-event-type.enum';
import { BuildAgentConfigService } from '../../app-builds/services/build-agent-config.service';
import { DedicatedPlacementService } from './dedicated-placement.service';
import { findSystemAppByLabel } from '../constants/system-app-catalog';
import { matchesAnyPattern } from '../utils/version-pattern';
import { normalizeMonorepoImageRef } from '../utils/image-ref.util';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { liveBundleSiblings } from '../utils/bundle-siblings.util';
import { stillCarried } from '../utils/deploy-in-flight.util';
import type { StackMember } from '../utils/guest-area-fit';
import { currentActor } from '../../auth/utils/actor-context';
import {
  assertNotBeingDeleted,
  deployTypeFor,
  DeployType,
  isOvertaken,
  LEAVING_STATUSES,
  originOf,
  ReleaseOrigin,
  requesterOf,
  STATUS_WHILE,
  isLeaving,
} from './release-gate.core';
import {
  RESUMED_FROM_PASS,
  RESUMES,
  STOPPED_REMOVAL_MESSAGE,
  removalCarried,
  resumesByItself,
} from '../utils/removal-pass';
import { installsTakenBy, limitedTo } from '../utils/services-taken.util';
import {
  ATTACHED_SERVICES_PORT,
  AttachedServiceRemoval,
  AttachedServicesPort,
} from '../interfaces/attached-services.port';
import {
  assertMayStart,
  assertNotStoppedForCopy,
} from '../../stacks/release-hold';

/**
 * Above the readiness wait, its longer form for volumes and the time an image
 * may take to download: when this fires first, Bull retries the job while the
 * first run is still waiting, and two deploys of one application overlap.
 */
const DEPLOY_JOB_TIMEOUT_MS = 30 * 60 * 1000;

/** Two releases asked for at once settle on the second try; past the third something keeps releasing. */
const TAKE_GENERATION_ATTEMPTS = 3;

export interface DeployApplicationJobData {
  operationId: string;
  applicationId: string;
  deployType: DeployType;
  origin?: ReleaseOrigin;
  /** The person who asked, when somebody did. */
  requestedBy?: string;
  rollbackRevisionNumber?: number;
  rollbackReason?: string;
  /** The build the image came from, when the release was asked for that build. */
  buildId?: string;
  /**
   * The image this deploy was enqueued for. Pinned so the render can't drift to a
   * stale value re-read from the app row while concurrent deploys race — a single
   * push fans out into several deploys and they must all render the same image.
   */
  imageRef?: string;
  /**
   * Desired-image fencing token at enqueue time. A job whose generation is older
   * than the app's current desiredImageGeneration has been superseded.
   */
  generation?: number;
  /** Components of the same stack not created yet, counted when a guest's area is shared out. */
  pendingSiblings?: StackMember[];
  /** Made to receive a backup, so it may be laying it down for hours before it answers. */
  restored?: boolean;
  /** The version of another application this image was, when it was promoted. */
  promotedFrom?: PromotedFrom;
  /** Asked by what makes the copy of a stack this is part of, which alone may start it early. */
  byCopy?: boolean;
}

export interface DeleteApplicationJobData {
  operationId: string;
  applicationId: string;
  userId?: string;
  /** How many passes came before this one. */
  pass?: number;
  /** Queued by the periodic check, not by the request. */
  resumed?: boolean;
}

/** Written on an operation whose job never reached the queue: nothing was attempted. */
export const NEVER_QUEUED_MESSAGE =
  'This release could not be started, and nothing was changed. Try again in a moment.';

/** The order a caller decided on no longer holds: another release came first. */
export class ReleaseOvertakenError extends ConflictException {
  constructor() {
    super({
      code: 'NEWER_RELEASE',
      message: 'A newer release of this application was started meanwhile.',
    });
  }
}

interface ReleaseRequest {
  operationType:
    | OperationType.DEPLOY_APPLICATION
    | OperationType.ROLLBACK_APPLICATION;
  deployTypeOf: (app: ApplicationEntity) => DeployType;
  /** What else changes on the application in the same write. */
  changesTo?: (app: ApplicationEntity) => Partial<ApplicationEntity>;
  userId?: string;
  origin?: ReleaseOrigin;
  /** Refuse, rather than queue behind it, when another release came first. */
  expectedGeneration?: number;
  byCopy?: boolean;
  metadata?: Record<string, unknown>;
  job?: Partial<DeployApplicationJobData>;
}

/** One attempt: the periodic check takes up again what a pass did not finish. */
export const DELETE_JOB_OPTIONS = {
  attempts: 1,
  timeout: 120000,
  removeOnComplete: true,
  removeOnFail: true,
};

@Injectable()
export class ApplicationDeployService {
  private readonly logger = new Logger(ApplicationDeployService.name);

  constructor(
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operationRepository: Repository<InfrastructureOperationEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applicationRepository: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    @InjectRepository(AppBuildEntity)
    private readonly appBuildRepository: Repository<AppBuildEntity>,
    @InjectQueue('application-deploy')
    private readonly deployQueue: Queue,
    @InjectQueue('app-build')
    private readonly buildQueue: Queue,
    private readonly applicationService: ApplicationService,
    private readonly appRevisionsRepository: AppRevisionsRepository,
    private readonly buildAgentConfig: BuildAgentConfigService,
    private readonly placementService: DedicatedPlacementService,
    @InjectRepository(CatalogInstallEntity)
    private readonly catalogInstalls: Repository<CatalogInstallEntity>,
    @Optional()
    private readonly moduleRef?: ModuleRef,
    @Optional()
    private readonly revisionRecord?: RevisionRecordService,
  ) {}

  /** Looked up when needed: what implements it is built on this service. */
  private attachedServices(): AttachedServicesPort | undefined {
    try {
      return this.moduleRef?.get<AttachedServicesPort>(ATTACHED_SERVICES_PORT, {
        strict: false,
      });
    } catch {
      return undefined;
    }
  }

  async deploy(
    id: string,
    dto: DeployApplicationDto,
    userId?: string,
    promotion?: { promotedFrom: PromotedFrom; expectedGeneration: number },
  ): Promise<InfrastructureOperationEntity> {
    const app = await this.applicationService.findById(id);
    assertNotBeingDeleted(app);

    await this.placementService.assertFitsOrThrow(app);

    if (dto.buildId) {
      return this.deployFromExistingBuild(id, dto.buildId, userId);
    }

    if (dto.useCurrentImage) {
      if (!app.imageRef)
        throw new BadRequestException(
          `Application ${id} has no image to redeploy`,
        );
      return this.triggerDeployWithImage(id, app.imageRef, userId);
    }

    // Deploy a specific pre-built image directly (works for all sourceTypes).
    // Checked before the GIT_BUILD guard so that deploying a known GHCR tag
    // via imageRef skips the build pipeline entirely.
    if (dto.imageRef) {
      return this.triggerDeployWithImage(id, dto.imageRef, userId, promotion);
    }

    // Path B: delegate to build pipeline for git_build source type.
    // The in-cluster build agent is demoted in favor of the managed offering
    // and is OFF by default — see BuildAgentConfigService. When disabled,
    // GIT_BUILD apps should be built via the GitHub Actions workflow path
    // (generateAndCommitWorkflowV3 + ApplicationBuildWatcherService), which
    // does not allocate anything in the flui-build namespace.
    if (app.sourceType === ApplicationSourceType.GIT_BUILD) {
      if (!this.buildAgentConfig.isInClusterBuildAgentEnabled()) {
        throw new ServiceUnavailableException(
          'In-cluster build agent is disabled. GIT_BUILD apps should be built ' +
            'via the GitHub Actions workflow path. Set ' +
            'FLUI_IN_CLUSTER_BUILD_AGENT_ENABLED=true to re-enable.',
        );
      }
      return this.triggerBuildPipeline(app, userId);
    }

    return this.enqueueRelease(app, {
      operationType: OperationType.DEPLOY_APPLICATION,
      deployTypeOf: (current) => deployTypeFor(current.status),
      userId,
    });
  }

  private async deployFromExistingBuild(
    applicationId: string,
    buildId: string,
    userId?: string,
  ): Promise<InfrastructureOperationEntity> {
    const build = await this.appBuildRepository.findOne({
      where: { id: buildId },
    });
    if (!build) throw new NotFoundException(`Build ${buildId} not found`);
    if (build.applicationId !== applicationId) {
      throw new BadRequestException(
        `Build ${buildId} does not belong to application ${applicationId}`,
      );
    }
    if (build.status !== AppBuildStatus.COMPLETED || !build.imageRef) {
      throw new BadRequestException(
        `Build ${buildId} is not completed or has no imageRef`,
      );
    }
    return this.releaseFinishedBuild(applicationId, build, userId);
  }

  /** By its content when that is known: a server that ran its tag before would run the old one again. */
  async releaseFinishedBuild(
    applicationId: string,
    build: Pick<AppBuildEntity, 'id' | 'imageRef' | 'imageDigest'>,
    userId?: string,
  ): Promise<InfrastructureOperationEntity> {
    return this.triggerDeployWithImage(
      applicationId,
      pinnedTo(build.imageRef, build.imageDigest),
      userId,
      { buildId: build.id },
    );
  }

  async rollback(
    id: string,
    dto: RollbackApplicationDto,
    userId?: string,
  ): Promise<InfrastructureOperationEntity> {
    if (!dto.revisionNumber && !dto.buildId) {
      throw new BadRequestException(
        'Either revisionNumber or buildId must be provided',
      );
    }

    const app = await this.applicationService.findById(id);
    assertNotBeingDeleted(app);

    // Resolve target revision — either by revisionNumber or by buildId
    const targetRevision = dto.revisionNumber
      ? await this.appRevisionsRepository.findByApplicationIdAndRevisionNumber(
          id,
          dto.revisionNumber,
        )
      : await this.appRevisionsRepository.findOne({
          where: {
            applicationId: id,
            buildId: dto.buildId,
            revisionNumber: Not(IsNull()),
          },
          order: { revisionNumber: 'DESC' },
        });

    if (!targetRevision) {
      const ref = dto.revisionNumber
        ? `revision ${dto.revisionNumber}`
        : `build ${dto.buildId}`;
      throw new NotFoundException(
        `No revision found for ${ref} on application ${id}`,
      );
    }

    const revisionNumber = targetRevision.revisionNumber;

    return this.enqueueRelease(app, {
      operationType: OperationType.ROLLBACK_APPLICATION,
      deployTypeOf: () => 'rollback',
      userId,
      metadata: {
        imageRef: await this.imageOf(app, targetRevision),
        targetRevisionNumber: revisionNumber,
        rollback: await this.scopeOf(app, targetRevision),
        rollbackReason: dto.reason,
      },
      job: {
        rollbackRevisionNumber: revisionNumber,
        rollbackReason: dto.reason,
      },
    });
  }

  private async imageOf(
    app: ApplicationEntity,
    { imageRef, imageDigest }: AppRevisionEntity,
  ): Promise<string | undefined> {
    return this.revisionRecord
      ? this.revisionRecord.imageOf(app, { imageRef, imageDigest })
      : imageRef && pinnedTo(imageRef, imageDigest);
  }

  /** What a rollback brings back and what it leaves, for whoever asked to read before it is done. */
  private async scopeOf(
    app: ApplicationEntity,
    target: AppRevisionEntity,
  ): Promise<RollbackScope> {
    const configuration = await this.revisionRecord
      ?.configurationAt(target.id)
      .catch((err: Error) => {
        this.logger.warn(
          `Configuration of revision ${target.revisionNumber} of ${app.name} not readable: ${err.message}`,
        );
        return null;
      });
    return rollbackScope(app, {
      imageDigest: target.imageDigest,
      configuration: configuration ?? null,
    });
  }

  /**
   * Refuse to delete one component of a bundle whose other components are
   * still running, unless that is explicitly what is meant: the bundle is
   * removed with `DELETE /applications/:id/install`.
   */
  async assertNotSplittingBundle(id: string, onlyThis: boolean): Promise<void> {
    if (onlyThis) return;
    const app = await this.applicationService.findById(id);
    const bundle = await liveBundleSiblings(
      this.applicationRepository,
      this.catalogInstalls,
      app,
    );
    if (!bundle?.siblings.length) return;
    if (bundle.install.status === CatalogInstallStatus.UNINSTALLING) return;
    const names = bundle.siblings.map((s) => s.name);
    throw new ConflictException({
      code: 'PART_OF_BUNDLE',
      message:
        `${app.name} is part of ${bundle.install.displayName}, together with ${names.join(', ')}. ` +
        'Remove the whole stack, or delete only this component (onlyThis=true) — the rest keeps running.',
      installId: bundle.install.id,
      bundleName: bundle.install.displayName,
      components: [app.name, ...names],
    });
  }

  /**
   * `services` are the installs the caller was shown as going with the
   * application: anything else that would go now is left.
   */
  async deleteApplication(
    id: string,
    userId?: string,
    shown: { services?: string[] } = {},
  ): Promise<InfrastructureOperationEntity> {
    this.logger.log(
      `[DELETE] deleteApplication() entry id=${id} userId=${userId ?? 'n/a'}`,
    );
    const app = await this.applicationService.findById(id);
    this.logger.log(
      `[DELETE] Loaded application ${app.name} (${app.id}) status=${app.status} systemProtected=${app.systemProtected}`,
    );

    if (app.systemProtected) {
      this.logger.warn(
        `[DELETE] Rejected: system-protected application ${app.name}`,
      );
      throw new BadRequestException(
        `Cannot delete system-protected application: ${app.name}`,
      );
    }

    if (isLeaving(app.status)) return this.resumeDeletion(app, userId, shown);

    // Read before anything goes, so the caller can say what is being taken.
    const services = await this.servicesGoingWith(id, shown);

    /**
     * Nothing to remove *from*, so nothing is queued.
     *
     * A cluster that has been deleted leaves its applications behind: their
     * rows still say `running`, their endpoints still say `IN_SYNC`, and the
     * normal path queues a job that will spend its retries looking for a
     * kubeconfig nobody has. There is no route to a delete except through the
     * cluster the application belongs to, so without this branch such an
     * application can never be removed at all.
     *
     * The record goes, and the operation says plainly that the machines were
     * already gone rather than claiming to have cleaned them up.
     */
    const cluster = await this.clusterRepository.findOne({
      where: { id: app.clusterId },
      select: { id: true, name: true, status: true, deletedAt: true },
    });
    if (beyondReach(cluster)) {
      this.logger.log(
        `[DELETE] ${app.name} belongs to a cluster that is ${cluster?.status ?? 'no longer registered'} — removing the record only`,
      );
      await this.applicationService.beginDeletion(app.id);
      const metadata = { attachedServices: services };
      await this.attachedServices()?.detachAll(
        app.id,
        installsTakenBy({ metadata }),
        userId,
      );
      await this.applicationService.softDelete(app.id);
      const orphanOperation = this.operationRepository.create({
        operationType: OperationType.DELETE_APPLICATION,
        status: OperationStatus.COMPLETED,
        resourceType: 'application',
        resourceName: app.name,
        resourceId: app.id,
        userId,
        totalSteps: 1,
        currentStepIndex: 1,
        currentStepProgress: 100,
        metadata: {
          applicationId: app.id,
          applicationName: app.name,
          clusterId: app.clusterId,
          orphan: true,
          ...metadata,
          note: `The cluster this application ran on is ${cluster?.status ?? 'no longer registered'}, so only the record was removed.`,
        },
      });
      return this.operationRepository.save(orphanOperation);
    }

    // Marked and recorded together, so whoever finds it marked also finds the
    // operation that is removing it.
    const savedOperation = await this.applicationRepository.manager.transaction(
      async (manager) =>
        (await this.applicationService.beginDeletion(id, manager))
          ? this.createDeletion(app, userId, services, manager)
          : null,
    );
    if (!savedOperation) return this.resumeDeletion(app, userId, shown);
    await this.queueDeletion(savedOperation, app.id, { userId });
    this.logger.log(
      `[DELETE] Queued deletion of ${app.name} (${app.id}), op=${savedOperation.id}`,
    );

    // Fire-and-forget: scrub any stuck jobs for this app from the build queue.
    // Kept off the request path because Bull's getWaiting/getActive/getDelayed
    // against a loaded Redis can take tens of seconds even when the result is empty.
    // Errors are already best-effort (just warnings), so losing them here is fine.
    void this.cleanBuildQueueForApp(app.id);

    this.logger.log(
      `[DELETE] deleteApplication() returning — app=${app.name} (${app.id}) op=${savedOperation.id}`,
    );

    return savedOperation;
  }

  private async servicesGoingWith(
    applicationId: string,
    shown: { services?: string[] },
  ): Promise<AttachedServiceRemoval[]> {
    return limitedTo(
      (await this.attachedServices()?.servicesRemovedWith(applicationId)) ?? [],
      shown.services,
    );
  }

  /**
   * The deletion already open for an application, put back to work if nothing
   * carries it any more. Asked by a second request, which is then answered
   * with the first one's operation, and by the periodic check, which has no
   * person behind it: it takes nothing that was not confirmed, and leaves
   * alone what an earlier version was asked for.
   */
  async resumeDeletion(
    app: ApplicationEntity,
    userId?: string,
    options: { periodic?: boolean; services?: string[] } = {},
  ): Promise<InfrastructureOperationEntity | null> {
    const last = await this.lastDeletion(app.id, this.operationRepository);
    const open =
      last?.status === OperationStatus.PENDING ||
      last?.status === OperationStatus.IN_PROGRESS;
    if (open && removalCarried(last)) return last;
    if (app.status === ApplicationStatus.DELETED && last) return last;

    const stopped = last?.status === OperationStatus.CANCELLED;
    if (options.periodic) {
      if (!resumesByItself(last)) return null;
      if (stopped) {
        await this.applicationService.abandonDeletion(app.id);
        return last;
      }
    } else if (!resumesByItself(last) || stopped) {
      const { operation, taken } = await this.recordDeletionAfter(
        last,
        app,
        userId,
        await this.servicesGoingWith(app.id, options),
        open,
      );
      if (taken) await this.queueDeletion(operation, app.id, { userId });
      return operation;
    }

    const { operation, taken } = open
      ? { operation: last, taken: true }
      : await this.recordDeletionAfter(
          last,
          app,
          last.userId ?? userId,
          last.metadata?.attachedServices ?? [],
        );
    if (!taken) return operation;
    await this.queueDeletion(operation, app.id, {
      userId: operation.userId ?? undefined,
      resumed: options.periodic,
    });
    this.logger.log(
      `[DELETE] Deletion of ${app.name} (${app.id}) put back to work, op=${operation.id}`,
    );
    return operation;
  }

  private async lastDeletion(
    applicationId: string,
    operations: Repository<InfrastructureOperationEntity>,
  ): Promise<InfrastructureOperationEntity | undefined> {
    const [last] = await operations.find({
      where: {
        resourceId: applicationId,
        operationType: OperationType.DELETE_APPLICATION,
      },
      order: { createdAt: 'DESC' },
      take: 1,
    });
    return last;
  }

  /**
   * A new operation for an application already marked. The lock on the
   * application makes requests take turns: one that finds an operation newer
   * than the one it read is answered with that, and records nothing.
   */
  private async recordDeletionAfter(
    seen: InfrastructureOperationEntity | undefined,
    app: ApplicationEntity,
    userId: string | undefined,
    services: AttachedServiceRemoval[],
    closeSeen = false,
  ): Promise<{ operation: InfrastructureOperationEntity; taken: boolean }> {
    return this.applicationRepository.manager.transaction(async (manager) => {
      await manager.findOne(ApplicationEntity, {
        where: { id: app.id },
        lock: { mode: 'pessimistic_write' },
        loadEagerRelations: false,
      });
      const operations = manager.getRepository(InfrastructureOperationEntity);
      const last = await this.lastDeletion(app.id, operations);
      if (last && last.id !== seen?.id)
        return { operation: last, taken: false };
      if (closeSeen) {
        await operations.update(seen.id, {
          status: OperationStatus.FAILED,
          errorMessage: STOPPED_REMOVAL_MESSAGE,
          completedAt: new Date(),
        });
      }
      const operation = await this.createDeletion(
        app,
        userId,
        services,
        manager,
      );
      return { operation, taken: true };
    });
  }

  private async createDeletion(
    app: ApplicationEntity,
    userId: string | undefined,
    attachedServices: AttachedServiceRemoval[],
    manager: EntityManager,
  ): Promise<InfrastructureOperationEntity> {
    const operationSteps = this.getDeleteOperationSteps();
    const operations = manager.getRepository(InfrastructureOperationEntity);
    return operations.save(
      operations.create({
        operationType: OperationType.DELETE_APPLICATION,
        status: OperationStatus.PENDING,
        resourceType: 'application',
        resourceName: app.name,
        resourceId: app.id,
        userId,
        totalSteps: operationSteps.length,
        currentStepIndex: 0,
        currentStepProgress: 0,
        metadata: {
          applicationId: app.id,
          applicationName: app.name,
          clusterId: app.clusterId,
          operationSteps,
          ...RESUMES,
          attachedServices,
        },
      }),
    );
  }

  private async queueDeletion(
    operation: InfrastructureOperationEntity,
    applicationId: string,
    extra: Pick<DeleteApplicationJobData, 'userId' | 'resumed'>,
  ): Promise<void> {
    const jobData: DeleteApplicationJobData = {
      operationId: operation.id,
      applicationId,
      ...extra,
      ...(extra.resumed ? { pass: RESUMED_FROM_PASS } : {}),
    };
    // The write marks the operation as carried from now on.
    await this.operationRepository.update(operation.id, {
      updatedAt: new Date(),
    });
    await this.deployQueue.add('delete-application', jobData, {
      ...DELETE_JOB_OPTIONS,
      // One waiting job is enough, however long the queue is.
      ...(extra.resumed ? { jobId: `resume-${operation.id}` } : {}),
    });
  }

  /**
   * Best-effort cleanup of stuck/pending build jobs for an application whose
   * delete has just been enqueued. Runs out-of-band (no caller awaits it) so
   * slow Redis scans can't block the HTTP request.
   */
  private async cleanBuildQueueForApp(applicationId: string): Promise<void> {
    const startedAt = Date.now();
    try {
      this.logger.log(
        `[DELETE] (bg) Scanning build queue for stuck jobs for app ${applicationId}`,
      );
      const [waitingJobs, activeJobs, delayedJobs] = await Promise.all([
        this.buildQueue.getWaiting(),
        this.buildQueue.getActive(),
        this.buildQueue.getDelayed(),
      ]);
      const appJobs = [...waitingJobs, ...activeJobs, ...delayedJobs].filter(
        (j) => j.data?.applicationId === applicationId,
      );
      this.logger.log(
        `[DELETE] (bg) Build queue scan (${Date.now() - startedAt}ms): waiting=${waitingJobs.length} active=${activeJobs.length} delayed=${delayedJobs.length} appMatching=${appJobs.length}`,
      );
      if (appJobs.length === 0) return;

      await Promise.all(
        appJobs.map((j) =>
          j
            .discard()
            .catch(() =>
              j
                .moveToFailed({ message: 'Application deleted' }, true)
                .catch(() => {}),
            ),
        ),
      );
      this.logger.log(
        `[DELETE] (bg) Discarded ${appJobs.length} build queue job(s) for deleted application ${applicationId}`,
      );
    } catch (err) {
      this.logger.warn(
        `[DELETE] (bg) Failed to clean build queue for application ${applicationId}: ${err.message}`,
      );
    }
  }

  /**
   * Trigger Path B build pipeline.
   * Enqueues directly to the app-build Bull queue (no service import → avoids circular dep).
   */
  private async triggerBuildPipeline(
    app: ApplicationEntity,
    userId?: string,
  ): Promise<InfrastructureOperationEntity> {
    const operationSteps = [
      {
        step: OperationStep.APP_BUILD_INIT,
        description: 'Initializing build',
        weight: 5,
      },
      {
        step: OperationStep.APP_BUILD_CREATE_JOB,
        description: 'Creating K8s build job',
        weight: 10,
      },
      {
        step: OperationStep.APP_BUILD_CLONING,
        description: 'Cloning repository',
        weight: 15,
      },
      {
        step: OperationStep.APP_BUILD_ANALYZING,
        description: 'Analyzing framework',
        weight: 10,
      },
      {
        step: OperationStep.APP_BUILD_BUILDING,
        description: 'Building image',
        weight: 45,
      },
      {
        step: OperationStep.APP_BUILD_PUSHING,
        description: 'Pushing image',
        weight: 10,
      },
      {
        step: OperationStep.APP_BUILD_FINALIZE,
        description: 'Finalizing build',
        weight: 5,
      },
    ];

    const operation = this.operationRepository.create({
      operationType: OperationType.BUILD_APPLICATION,
      status: OperationStatus.PENDING,
      resourceType: 'application',
      resourceName: app.name,
      resourceId: app.id,
      userId,
      totalSteps: operationSteps.length,
      currentStepIndex: 0,
      currentStepProgress: 0,
      metadata: {
        applicationId: app.id,
        applicationName: app.name,
        clusterId: app.clusterId,
        operationSteps,
      },
    });

    const savedOperation = await this.operationRepository.save(operation);

    // AppBuildEntity is created by the processor when buildId is not provided.
    await this.buildQueue.add(
      'build-from-source',
      {
        applicationId: app.id,
        operationId: savedOperation.id,
      },
      {
        attempts: 1,
        timeout: 1800000,
      },
    );

    this.logger.log(
      `Build job enqueued for application ${app.name} (${app.id}), operation: ${savedOperation.id}`,
    );

    return savedOperation;
  }

  /**
   * Atomically create an application from a completed standalone build and trigger the first deploy.
   * Race-guarded: only one caller can claim a given build (UPDATE WHERE applicationId IS NULL).
   */
  async createFromBuild(
    clusterId: string,
    dto: CreateApplicationDto,
    userId: string | undefined,
    userEmail: string | undefined,
  ): Promise<CreateApplicationResponseDto> {
    const buildId = dto.buildId;

    // 1. Validate the build
    const build = await this.appBuildRepository.findOne({
      where: { id: buildId },
    });
    if (!build) throw new NotFoundException(`Build ${buildId} not found`);
    if (build.status !== AppBuildStatus.COMPLETED) {
      throw new BadRequestException(
        `Build ${buildId} is not COMPLETED (status: ${build.status})`,
      );
    }
    if (build.applicationId !== null) {
      throw new BadRequestException(
        `Build ${buildId} is already linked to application ${build.applicationId}`,
      );
    }
    if (!build.imageRef) {
      throw new BadRequestException(`Build ${buildId} has no imageRef`);
    }
    if (build.targetClusterId && build.targetClusterId !== clusterId) {
      throw new BadRequestException(
        `Build ${buildId} targets cluster ${build.targetClusterId}, not ${clusterId}`,
      );
    }

    // 2. Create the application
    const appEntity = await this.applicationService.create(
      clusterId,
      dto,
      userId,
    );

    // 3. Race guard: atomically claim the build for this application
    const result = await this.appBuildRepository.update(
      { id: buildId, applicationId: IsNull() },
      { applicationId: appEntity.id },
    );
    if (result.affected === 0) {
      await this.applicationService
        .updateStatus(appEntity.id, ApplicationStatus.FAILED)
        .catch(() => {});
      throw new ConflictException(
        `Build ${buildId} was already claimed by another application`,
      );
    }

    // 4. Set imageRef on application
    await this.applicationRepository.update(appEntity.id, {
      imageRef: build.imageRef,
    });

    // Persist gitUrl and branch from standalone build into sourceConfig so future rebuilds can resolve the repo and branch
    if (
      build.gitUrl &&
      !(appEntity.sourceConfig as GitBuildSourceConfig)?.repositoryId
    ) {
      await this.applicationRepository.update(appEntity.id, {
        sourceConfig: {
          ...(appEntity.sourceConfig as GitBuildSourceConfig),
          gitUrl: build.gitUrl,
          branch: build.branch,
        } as ApplicationSourceConfig,
      });
    }

    // 5. Create first revision
    const revision = await this.appRevisionsRepository.createAuditEvent({
      applicationId: appEntity.id,
      eventType: AppEventType.DEPLOY,
      actor: { type: AppEventActorType.API },
      revisionNumber: 1,
      buildId,
      imageRef: build.imageRef,
      commitSha: build.commitSha,
      sourceConfigSnapshot: appEntity.sourceConfig,
      envSnapshot: appEntity.env,
      resourcesSnapshot: appEntity.resources,
      replicas: appEntity.replicas,
      status: ApplicationStatus.PROVISIONING,
      deployedBy: userId,
    });

    // 6. Point app to first revision
    await this.applicationRepository.update(appEntity.id, {
      currentRevisionId: revision.id,
      status: ApplicationStatus.PROVISIONING,
    });

    // 7. Enqueue deploy
    const deployOperation = await this.triggerDeployWithImage(
      appEntity.id,
      pinnedTo(build.imageRef, build.imageDigest),
      userId,
    );

    // 8. Update revision with operationId (best-effort)
    await this.appRevisionsRepository
      .update(revision.id, { operationId: deployOperation.id })
      .catch(() => {});

    const application = this.applicationService.toResponseDto(
      await this.applicationService.findById(appEntity.id),
    );

    return {
      application,
      operation: {
        id: deployOperation.id,
        status: deployOperation.status,
        totalSteps: deployOperation.totalSteps,
        operationType: deployOperation.operationType,
      },
      firstRevisionId: revision.id,
    };
  }

  /** Back-compat shim — delegates to the single desired-image writer. */
  async triggerDeployWithImage(
    applicationId: string,
    imageRef: string,
    userId?: string,
    extras?: {
      buildId?: string | null;
      pendingSiblings?: StackMember[];
      restored?: boolean;
      origin?: ReleaseOrigin;
      expectedGeneration?: number;
      builtDigest?: string | null;
      promotedFrom?: PromotedFrom;
    },
  ): Promise<InfrastructureOperationEntity> {
    return this.setDesiredImage(applicationId, imageRef, { userId, ...extras });
  }

  /**
   * The ONE writer of the desired image: validates once, sets provenance, and
   * enqueues a single deploy. Idempotent — an
   * in-flight deploy for the same image is reused rather than stacked.
   */
  async setDesiredImage(
    applicationId: string,
    imageRef: string,
    opts?: {
      userId?: string;
      buildId?: string | null;
      expectedGeneration?: number;
      pendingSiblings?: StackMember[];
      restored?: boolean;
      origin?: ReleaseOrigin;
      /** The content the image was built with, when a build said so. */
      builtDigest?: string | null;
      promotedFrom?: PromotedFrom;
      byCopy?: boolean;
    },
  ): Promise<InfrastructureOperationEntity> {
    const app = await this.applicationService.findById(applicationId);
    assertNotBeingDeleted(app);

    // Every deploy path funnels through here, so this is the one place to stop a
    // bare monorepo ref (stale fossil, old build record, racing redeploy) from
    // being persisted to app.imageRef and fighting the build watcher every tick.
    imageRef = this.normalizeMonorepoImageRef(app, imageRef);
    imageRef =
      (await this.revisionRecord?.releasable(
        app,
        imageRef,
        opts?.builtDigest,
      )) ?? imageRef;
    const builtDigest = digestIn(imageRef) ?? opts?.builtDigest;
    const lastReleaseOp = await this.operationRepository.findOne({
      where: {
        resourceId: applicationId,
        operationType: In([
          OperationType.DEPLOY_APPLICATION,
          OperationType.ROLLBACK_APPLICATION,
        ]),
        status: OperationStatus.COMPLETED,
      },
      order: { createdAt: 'DESC' },
    });
    const previousImageRef =
      (lastReleaseOp?.metadata as { imageRef?: string } | undefined)
        ?.imageRef ?? null;

    // Curated-version guard for system apps: blocks deploys outside the
    // allowed range regardless of which entry point reached this method
    // (deploy, redeployGhcrTag, etc.).
    this.assertImageRefAllowed(app, imageRef);

    // Idempotency guard: if we already have an operation for this exact
    // imageRef that is still pending or in-progress, reuse it rather than
    // launching a second deploy on top of itself.
    const existingOp = await this.operationRepository.findOne({
      where: {
        resourceId: applicationId,
        operationType: OperationType.DEPLOY_APPLICATION,
        status: In([OperationStatus.PENDING, OperationStatus.IN_PROGRESS]),
      },
      order: { createdAt: 'DESC' },
    });
    if (
      existingOp &&
      existingOp.metadata?.imageRef === imageRef &&
      stillCarried(existingOp, new Date()) &&
      !isOvertaken(
        existingOp.metadata?.generation as number | undefined,
        app.desiredImageGeneration,
      )
    ) {
      this.logger.log(
        `Deploy for ${app.name} with imageRef ${imageRef} already in progress (op ${existingOp.id}), returning existing operation`,
      );
      return existingOp;
    }

    return this.enqueueRelease(app, {
      operationType: OperationType.DEPLOY_APPLICATION,
      deployTypeOf: (current) => deployTypeFor(current.status),
      changesTo: (current) => ({
        imageRef,
        ...(opts?.buildId ? { desiredBuildId: opts.buildId } : {}),
        sourceConfig: {
          ...current.sourceConfig,
          imageRef,
        } as ApplicationSourceConfig,
      }),
      userId: opts?.userId,
      origin: opts?.origin,
      expectedGeneration: opts?.expectedGeneration,
      byCopy: opts?.byCopy,
      metadata: {
        imageRef,
        digest: this.extractDigestFromImageRef(imageRef),
        previousImageRef,
        buildId: opts?.buildId,
        ...(builtDigest ? { builtDigest } : {}),
        ...(opts?.promotedFrom && { promotedFrom: opts.promotedFrom }),
      },
      job: {
        imageRef,
        ...(opts?.promotedFrom && { promotedFrom: opts.promotedFrom }),
        ...(opts?.buildId ? { buildId: opts.buildId } : {}),
        ...(opts?.pendingSiblings?.length && {
          pendingSiblings: opts.pendingSiblings,
        }),
        ...(opts?.restored && { restored: true }),
      },
    });
  }

  /**
   * The one place a release is queued. It takes the next generation, then
   * records the operation, then queues the job; a release that cannot be
   * queued puts the application back as it was, its place included: a release
   * already waiting would otherwise count as overtaken by one that never ran.
   */
  private async enqueueRelease(
    app: ApplicationEntity,
    release: ReleaseRequest,
  ): Promise<InfrastructureOperationEntity> {
    if (!release.byCopy) {
      await assertMayStart(this.applicationRepository.manager, app);
      await this.assertNotStopped(app);
    }
    const { before, generation } = await this.takeNextGeneration(app, release);
    const deployType = release.deployTypeOf(before);
    const origin = release.origin ?? originOf(currentActor());
    const operationSteps = this.getDeployOperationSteps();
    let operation: InfrastructureOperationEntity | undefined;

    try {
      operation = await this.operationRepository.save(
        this.operationRepository.create({
          operationType: release.operationType,
          status: OperationStatus.PENDING,
          resourceType: 'application',
          resourceName: app.name,
          resourceId: app.id,
          userId: release.userId,
          totalSteps: operationSteps.length,
          currentStepIndex: 0,
          currentStepProgress: 0,
          metadata: {
            applicationId: app.id,
            applicationName: app.name,
            clusterId: app.clusterId,
            deployType,
            origin,
            generation,
            ...release.metadata,
            operationSteps,
          },
        }),
      );

      // Whoever stops it looks for this operation only after saying so.
      if (!release.byCopy) await this.assertNotStopped(app);

      const job: DeployApplicationJobData = {
        operationId: operation.id,
        applicationId: app.id,
        deployType,
        generation,
        origin,
        requestedBy: requesterOf(origin, release.userId),
        ...(release.byCopy && { byCopy: true }),
        ...release.job,
      };
      await this.deployQueue.add('deploy-application', job, {
        attempts: 2,
        backoff: { type: 'exponential', delay: 5000 },
        timeout: DEPLOY_JOB_TIMEOUT_MS,
      });
    } catch (error) {
      await this.putBack(before, generation, release, operation?.id);
      throw error;
    }

    this.logger.log(
      `Release queued for ${app.name} (${app.id}): type=${deployType} origin=${origin} generation=${generation} operation=${operation.id}`,
    );
    return operation;
  }

  private assertNotStopped(app: ApplicationEntity): Promise<void> {
    return assertNotStoppedForCopy(this.applicationRepository.manager, app);
  }

  /**
   * One conditional write: the generation, the status and the image move
   * together, and only while the application is not on its way out. A deletion
   * that arrives between the read and the write therefore always wins.
   */
  private async takeNextGeneration(
    app: ApplicationEntity,
    release: ReleaseRequest,
  ): Promise<{ before: ApplicationEntity; generation: number }> {
    let before = app;
    for (let attempt = 0; attempt < TAKE_GENERATION_ATTEMPTS; attempt++) {
      assertNotBeingDeleted(before);
      const current = before.desiredImageGeneration ?? 0;
      if (
        release.expectedGeneration !== undefined &&
        release.expectedGeneration !== current
      ) {
        throw new ReleaseOvertakenError();
      }
      const { affected } = await this.applicationRepository.update(
        {
          id: app.id,
          desiredImageGeneration: current,
          status: Not(In(LEAVING_STATUSES)),
        },
        {
          ...release.changesTo?.(before),
          desiredImageGeneration: current + 1,
          status: STATUS_WHILE[release.deployTypeOf(before)],
        },
      );
      if (affected) return { before, generation: current + 1 };
      before = await this.applicationService.findById(app.id);
    }
    throw new ReleaseOvertakenError();
  }

  private async putBack(
    before: ApplicationEntity,
    generation: number,
    release: ReleaseRequest,
    operationId?: string,
  ): Promise<void> {
    const changed = Object.keys(release.changesTo?.(before) ?? {});
    const previous = Object.fromEntries(
      changed.map((key) => [
        key,
        before[key as keyof ApplicationEntity] ?? null,
      ]),
    );
    await this.applicationRepository
      .update(
        {
          id: before.id,
          desiredImageGeneration: generation,
          status: Not(In(LEAVING_STATUSES)),
        },
        {
          ...previous,
          status: before.status,
          desiredImageGeneration: generation - 1,
        },
      )
      .catch((err: Error) =>
        this.logger.error(
          `Could not put ${before.name} back after a release that never started: ${err.message}`,
        ),
      );
    if (!operationId) return;
    await this.operationRepository
      .update(operationId, {
        status: OperationStatus.FAILED,
        errorMessage: NEVER_QUEUED_MESSAGE,
        completedAt: new Date(),
      })
      .catch((err: Error) =>
        this.logger.error(
          `Could not close operation ${operationId}: ${err.message}`,
        ),
      );
  }

  /** Repair a bare monorepo ref before it's persisted or enqueued (see util). */
  private normalizeMonorepoImageRef(
    app: ApplicationEntity,
    imageRef: string,
  ): string {
    const cfg = app.sourceConfig as GitBuildSourceConfig | undefined;
    if (cfg?.type !== 'git_build' || !cfg.subPath) return imageRef;
    const rewritten = normalizeMonorepoImageRef(imageRef, cfg.subPath);
    if (rewritten !== imageRef) {
      // Repair kept as a transitional safety net, but log the caller stack so a
      // remaining bare-ref emitter is attributable instead of silently hidden.
      this.logger.warn(
        `Normalized monorepo imageRef for ${app.slug}: "${imageRef}" → "${rewritten}" ` +
          `(missing subPath "${cfg.subPath}"). A caller handed a bare {repo}:{tag} ref.\n` +
          new Error('bare monorepo imageRef — caller trace').stack,
      );
    }
    return rewritten;
  }

  private getDeployOperationSteps() {
    return [
      {
        step: OperationStep.APP_DEPLOY_INIT,
        description: 'Initializing deployment',
        weight: 5,
      },
      {
        step: OperationStep.APP_DEPLOY_GENERATE_MANIFESTS,
        description: 'Generating K8s manifests',
        weight: 10,
      },
      {
        step: OperationStep.APP_DEPLOY_APPLY_MANIFESTS,
        description: 'Applying manifests to cluster',
        weight: 30,
      },
      {
        step: OperationStep.APP_DEPLOY_WAIT_READY,
        description: 'Waiting for resources to be ready',
        weight: 45,
      },
      {
        step: OperationStep.APP_DEPLOY_FINALIZE,
        description: 'Finalizing deployment',
        weight: 10,
      },
    ];
  }

  private getDeleteOperationSteps() {
    return [
      {
        step: OperationStep.APP_DELETE_INIT,
        description: 'Initializing deletion',
        weight: 10,
      },
      {
        step: OperationStep.APP_DELETE_K8S_RESOURCES,
        description: 'Removing Kubernetes resources',
        weight: 80,
      },
      {
        step: OperationStep.APP_DELETE_FINALIZE,
        description: 'Finalizing deletion',
        weight: 10,
      },
    ];
  }

  /**
   * For RAW_MANIFEST system apps with curated `allowedVersions`, reject
   * deploy attempts whose imageRef tag falls outside the supported range.
   * Defense in depth: the version-picker UI already filters these out, but
   * direct API calls would otherwise bypass the curation.
   *
   * Non-system apps and system apps without allowedVersions are unrestricted.
   */
  private assertImageRefAllowed(
    app: ApplicationEntity,
    imageRef: string,
  ): void {
    if (!app.systemProtected) return;
    if (app.sourceType !== ApplicationSourceType.RAW_MANIFEST) return;

    const label = app.labels?.['app'] ?? app.slug;
    const def = findSystemAppByLabel(label);
    const allowed = def?.imageSource?.allowedVersions;
    if (!allowed || allowed.length === 0) return;
    if (allowed.includes('*')) return;

    const ref = imageRef.split('@')[0];
    const lastColon = ref.lastIndexOf(':');
    const lastSlash = ref.lastIndexOf('/');
    const tag = lastColon > lastSlash ? ref.slice(lastColon + 1) : 'latest';

    if (!matchesAnyPattern(tag, allowed)) {
      throw new BadRequestException(
        `Version "${tag}" is not in the allowed range for system app "${app.name}". Allowed patterns: ${allowed.join(', ')}.`,
      );
    }
  }

  private extractDigestFromImageRef(
    imageRef: string | null | undefined,
  ): string | null {
    if (!imageRef) return null;
    const at = imageRef.lastIndexOf('@');
    if (at < 0) return null;
    const rest = imageRef.slice(at + 1);
    return /^sha256:[0-9a-f]{64}$/.test(rest) ? rest : null;
  }
}
