import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bull';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  MoreThan,
  Repository,
} from 'typeorm';
import { ClusterEntity, ClusterStatus } from '../entities/cluster.entity';
import { outstanding } from '../../../stacks/core/instance-room.core';
import { InstanceReservationsService } from './instance-reservations.service';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { ApplicationStatus } from '../../../applications/enums/application-status.enum';
import { ApplicationServiceEntity } from '../../../attached-services/entities/application-service.entity';
import { AppEndpointEntity } from '../../../dns/entities/app-endpoint.entity';
import { ReconciliationStatus } from '../../shared/enums/reconciliation-status.enum';
import { AppEndpointReconciliationService } from '../../../dns/services/app-endpoint-reconciliation.service';
import { EndpointModeResolverService } from '../../../dns/services/endpoint-mode-resolver.service';
import { HostnameMode } from '../../../dns/enums/hostname-mode.enum';
import { ClusterDnsZoneEntity } from '../../../dns/entities/cluster-dns-zone.entity';
import { CatalogInstallEntity } from '../../../catalog/entities/catalog-install.entity';
import { BackupPolicyEntity } from '../../../backups/entities/backup-policy.entity';
import { resumedOnLiveCluster } from '../../../backups/utils/policy-cluster.util';
import { KubernetesService } from '../../shared/services/kubernetes.service';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { ApplicationDeployService } from '../../../applications/services/application-deploy.service';
import { RebuildDataRestorer } from '../../../backups/services/rebuild-data-restorer.service';
import { DnsZoneReconciliationService } from '../../../dns/services/dns-zone-reconciliation.service';
import { BackupJobsService } from '../../../backups/services/backup-jobs.service';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationStep,
  OperationType,
} from '../../servers/entities/infrastructure-operations.entity';
import {
  OrderableApp,
  RebuildDependency,
  orderForRebuild,
  rebuildDependencies,
  waitsFor,
} from './rebuild-order.util';
import { ControlRestoreSourceService } from './control-restore-source.service';
import {
  ControlRestorePlan,
  EndpointMove,
  EndpointMoves,
  RebuildMode,
  RebuildPhase,
  RebuildPlan,
  RebuildPlanApp,
  RebuildResult,
  RebuildResultApp,
} from '../interfaces/cluster-rebuild.interface';
import {
  modeRefusals,
  refusedControlPlan,
} from '../utils/control-restore.util';
import {
  blockingRefusals,
  isPlatformComponent,
  isRebuildable,
  isTemporary,
  isRetired,
  parseCpuMillis,
  parseMemoryMi,
} from '../utils/rebuild-scope.util';

const REACHABILITY_PROBE_MS = 20_000;

/** Their limits do not fit, but what they set aside does: they all start. */
function fitsWhatTheySetAside(
  capacity: NonNullable<RebuildPlan['capacity']>,
): boolean {
  const setAside = capacity.requestedMemoryMi;
  return (
    setAside !== undefined &&
    setAside <= capacity.availableMemoryMi &&
    capacity.requiredCpuMillis <= capacity.availableCpuMillis
  );
}
const REBUILD_JOB_TIMEOUT_MS = 3_600_000;
const DEPLOY_POLL_MS = 5_000;
const DEPLOY_WAIT_MS = 20 * 60_000;

/**
 * Re-materialises the applications of a lost cluster onto a live one: the
 * records supply the shape, the backups the contents.
 *
 * Limits: only what Flui created, only the container and not what is inside
 * it, and it needs a live control plane.
 */
@Injectable()
export class ClusterRebuildService {
  private readonly logger = new Logger(ClusterRebuildService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepo: Repository<ClusterEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly appRepo: Repository<ApplicationEntity>,
    @InjectRepository(AppEndpointEntity)
    private readonly endpointRepo: Repository<AppEndpointEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly catalogInstallRepo: Repository<CatalogInstallEntity>,
    @InjectRepository(BackupPolicyEntity)
    private readonly policyRepo: Repository<BackupPolicyEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operationRepo: Repository<InfrastructureOperationEntity>,
    @InjectQueue('infrastructure') private readonly infrastructureQueue: Queue,
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
    @Inject(forwardRef(() => ApplicationDeployService))
    private readonly deploy: ApplicationDeployService,
    @Inject(forwardRef(() => RebuildDataRestorer))
    private readonly dataRestorer: RebuildDataRestorer,
    @Inject(forwardRef(() => BackupJobsService))
    private readonly backupJobs: BackupJobsService,
    @Inject(forwardRef(() => AppEndpointReconciliationService))
    private readonly endpointReconciliation: AppEndpointReconciliationService,
    @Inject(forwardRef(() => EndpointModeResolverService))
    private readonly endpointMode: EndpointModeResolverService,
    @Inject(forwardRef(() => DnsZoneReconciliationService))
    private readonly zoneReconciliation: DnsZoneReconciliationService,
    @InjectRepository(ClusterDnsZoneEntity)
    private readonly zoneAssignmentRepo: Repository<ClusterDnsZoneEntity>,
    private readonly dataSource: DataSource,
    @InjectRepository(ApplicationServiceEntity)
    private readonly attachmentRepo: Repository<ApplicationServiceEntity>,
    private readonly controlSources: ControlRestoreSourceService,
    @Optional()
    private readonly reservations?: InstanceReservationsService,
  ) {}

  async plan(fromId: string, toId: string): Promise<RebuildPlan> {
    return this.planBetween(fromId, toId, 'workload');
  }

  private async planBetween(
    fromId: string,
    toId: string,
    mode: RebuildMode,
  ): Promise<RebuildPlan> {
    const from = await this.mustFindCluster(fromId, 'from');
    const to = await this.mustFindCluster(toId, 'to');
    const refusals: string[] = [];

    if (from.id === to.id) {
      refusals.push('A cluster cannot be rebuilt onto itself.');
    }
    refusals.push(...modeRefusals(mode, from, to));
    if (to.status !== ClusterStatus.READY) {
      refusals.push(
        `The destination is ${to.status}, not ready. Applications can only be ` +
          'rebuilt onto a cluster that can accept them.',
      );
    }

    // A source that still answers is not lost, and moving a live cluster is a
    // migration: it drains rather than rebuilds, and the two must not be
    // confused by a command that assumes nothing is running.
    const sourceState = await this.probeSource(from);
    if (sourceState === 'answering') {
      refusals.push(
        `${from.name} is still reachable. A rebuild re-materialises what was ` +
          'lost; moving a working cluster is a migration, which drains it ' +
          'instead of recreating from records.',
      );
    }
    const warnings: string[] =
      sourceState === 'silent'
        ? [
            `${from.name} did not answer within ${REACHABILITY_PROBE_MS / 1000} ` +
              'seconds. That is what a cluster that is gone looks like, and also ' +
              'what one merely cut off from the control plane looks like — if it ' +
              'is the second, its applications are still running and still ' +
              'writing, and rebuilding makes a second copy of each.',
          ]
        : [];

    // Two sets, because `repoint` is the first thing a rebuild does and it
    // changes the very column this used to select on: an application that got
    // past step one vanished from the plan, and a rebuild that failed halfway
    // could never be resumed by the same command — which is the property the
    // phase ledger exists to provide. So: still on the source, or carrying a
    // ledger that names this destination.
    const listed = await this.appRepo
      .createQueryBuilder('a')
      .where('a."clusterId" = :fromId', { fromId: from.id })
      .orWhere(`a."metadata"::jsonb -> 'rebuild' ->> 'to' = :toId`, {
        toId: to.id,
      })
      .orderBy('a.name', 'ASC')
      .getMany();
    // What the platform installs itself is the destination's own installation's
    // to provide; rebuilding a mirror of it would deploy a second copy of the
    // platform next to the first. A deleted row is history, not an application.
    const platform = listed.filter(isPlatformComponent);
    const apps = listed.filter(isRebuildable);
    if (platform.length > 0) {
      warnings.push(
        `${platform.length} platform component(s) recorded on ${from.name} are ` +
          `not rebuilt: ${to.name} runs its own.`,
      );
    }

    const temporary = listed.filter(isTemporary);
    if (temporary.length > 0) {
      warnings.push(
        `${temporary.length} application(s) of temporary instances are not ` +
          `rebuilt: ${temporary.map((app) => app.slug).join(', ')}. Ask for new ` +
          `instances once the applications they copy are back.`,
      );
    }

    const deps = await this.dependenciesOf(apps);
    const ordered = orderForRebuild(apps, deps);
    const after = waitsFor(apps, deps);
    const planned = await Promise.all(
      ordered.map(async (app) => {
        const entry = await this.planApp(app, to.id);
        const waits = after.get(app.id);
        return waits?.length ? { ...entry, after: waits } : entry;
      }),
    );
    if (mode === 'control') {
      warnings.push(...(await this.controlSources.dnsWarnings(from, to)));
    }

    const capacity = await this.planCapacity(to, apps).catch((err: Error) => {
      refusals.push(
        `The destination's capacity could not be read (${err.message}), so the ` +
          'whole set cannot be checked against it before starting.',
      );
      return undefined;
    });
    let capacityRefusal: string | undefined;
    if (capacity && !capacity.fits && fitsWhatTheySetAside(capacity)) {
      warnings.push(
        `The applications' memory limits add up to ${capacity.requiredMemoryMi}Mi and ` +
          `the destination has ${capacity.availableMemoryMi}Mi, but together they set aside ` +
          `${capacity.requestedMemoryMi}Mi, so they all start. One may be stopped for ` +
          'memory if it reaches its limit while the node is full: a larger server, or a ' +
          'worker, removes that risk.',
      );
    } else if (capacity && !capacity.fits) {
      capacityRefusal =
        `The destination does not have room for all ${apps.length} applications ` +
        `(needs ${capacity.requiredCpuMillis}m CPU and ${capacity.requiredMemoryMi}Mi, ` +
        `has ${capacity.availableCpuMillis}m and ${capacity.availableMemoryMi}Mi` +
        (capacity.requestedMemoryMi === undefined
          ? ''
          : `; they set aside ${capacity.requestedMemoryMi}Mi of memory`) +
        '). Checked for the whole set, because a rebuild that fits app by app and ' +
        'runs out halfway leaves half a cluster.';
      refusals.push(capacityRefusal);
    }

    return {
      mode,
      from: { id: from.id, name: from.name, status: from.status },
      to: { id: to.id, name: to.name, status: to.status },
      apps: planned,
      refusals,
      ...(capacityRefusal ? { capacityRefusal } : {}),
      warnings,
      capacity,
    };
  }

  /**
   * The applications of the control cluster this installation was restored
   * from, onto this installation's own control cluster.
   *
   * After a platform backup is loaded into a fresh install, every application
   * that ran on the old control still names it — a row the restore retired,
   * on a machine that is gone. On a single-cluster install that is every
   * application there is. This is the rebuild with the old control as the
   * source and the live one as the destination: the same phases, the same
   * ledger, the same re-run that continues instead of starting over.
   *
   * `fromId` may be omitted when exactly one earlier control cluster still has
   * applications recorded on it.
   */
  async planControlRestore(fromId?: string): Promise<ControlRestorePlan> {
    const resolved = await this.controlSources.resolve(fromId);
    if ('refusal' in resolved) return refusedControlPlan(resolved);
    const plan = await this.planBetween(
      resolved.from.id,
      resolved.to.id,
      'control',
    );
    return { ...plan, candidates: resolved.candidates };
  }

  async startControlRestore(
    userId: string,
    opts: { fromId?: string; includeStopped?: boolean; force?: boolean } = {},
  ): Promise<InfrastructureOperationEntity> {
    const resolved = await this.controlSources.resolve(opts.fromId);
    if ('refusal' in resolved) {
      throw new BadRequestException(resolved.refusal);
    }
    return this.start(userId, resolved.from.id, resolved.to.id, {
      includeStopped: opts.includeStopped,
      force: opts.force,
      mode: 'control',
    });
  }

  /**
   * What the records say each application uses, so a database is back before
   * the application that reads it. Best effort: without it the order falls
   * back to databases first, then by name.
   */
  private async dependenciesOf(
    apps: ApplicationEntity[],
  ): Promise<RebuildDependency[]> {
    if (apps.length < 2) return [];
    const orderable = apps as unknown as OrderableApp[];
    try {
      const ids = apps.map((a) => a.id);
      const installIds = [
        ...new Set(
          apps
            .map(
              (a) =>
                (a.metadata as Record<string, unknown> | null)
                  ?.catalogInstallId as string | undefined,
            )
            .filter((id): id is string => !!id),
        ),
      ];
      const installs = installIds.length
        ? await this.catalogInstallRepo.find({
            where: { id: In(installIds) },
          })
        : [];
      const attachments = await this.attachmentRepo.find({
        where: { applicationId: In(ids), deletedAt: IsNull() },
      });
      return rebuildDependencies(orderable, installs, attachments);
    } catch (err) {
      this.logger.warn(
        `[rebuild] dependencies not read, ordering by kind and name: ${err instanceof Error ? err.message : String(err)}`,
      );
      return rebuildDependencies(orderable);
    }
  }

  /**
   * The plan runs here rather than in the job so a refusal reaches the person
   * who typed the command, not a log nobody is watching.
   */
  async start(
    userId: string,
    fromId: string,
    toId: string,
    opts: {
      includeStopped?: boolean;
      force?: boolean;
      mode?: RebuildMode;
    } = {},
  ): Promise<InfrastructureOperationEntity> {
    const mode = opts.mode ?? 'workload';
    const plan = await this.planBetween(fromId, toId, mode);
    const blocking = blockingRefusals(plan, opts.force);
    if (blocking.length > 0) {
      throw new BadRequestException(blocking.join(' '));
    }

    const from = await this.mustFindCluster(fromId, 'from');
    const to = await this.mustFindCluster(toId, 'to');
    await this.refuseConcurrentRun(from);
    const willAttempt = plan.apps.filter(
      (a) =>
        !a.blocked &&
        (a.status === ApplicationStatus.RUNNING || opts.includeStopped),
    );

    const operation = await this.operationRepo.save(
      this.operationRepo.create({
        operationType: OperationType.REBUILD_CLUSTER,
        status: OperationStatus.PENDING,
        resourceType: 'cluster',
        resourceName: from.name,
        resourceId: from.id,
        provider: to.provider as never,
        totalSteps: willAttempt.length,
        currentStepIndex: 0,
        currentStepProgress: 0,
        userId,
        metadata: {
          fromClusterId: from.id,
          fromClusterName: from.name,
          toClusterId: to.id,
          toClusterName: to.name,
          mode,
          includeStopped: opts.includeStopped ?? false,
          ...(opts.force && plan.capacityRefusal
            ? { forcedPastCapacity: plan.capacityRefusal }
            : {}),
          apps: [],
          operationSteps: rebuildAppSteps(willAttempt),
          estimatedDurationInSeconds: 180 * Math.max(willAttempt.length, 1),
        },
      }),
    );

    await this.infrastructureQueue.add(
      'rebuild-cluster',
      {
        operationId: operation.id,
        userId,
        fromId: from.id,
        toId: to.id,
        includeStopped: opts.includeStopped ?? false,
        force: opts.force ?? false,
        mode,
      },
      { attempts: 1, timeout: REBUILD_JOB_TIMEOUT_MS },
    );

    this.logger.log(
      `Queued rebuild of ${from.name} onto ${to.name} — ${willAttempt.length} application(s), operation ${operation.id}`,
    );
    return operation;
  }

  /**
   * Two runs over the same applications would deploy each twice and load its
   * dump twice at once. A run older than the job's own timeout is not in
   * flight any more, whatever its row still says — an API restart leaves one
   * behind — so it does not block the re-run that continues it.
   */
  private async refuseConcurrentRun(from: ClusterEntity): Promise<void> {
    const running = await this.operationRepo.findOne({
      where: {
        operationType: OperationType.REBUILD_CLUSTER,
        resourceId: from.id,
        status: In([OperationStatus.PENDING, OperationStatus.IN_PROGRESS]),
        createdAt: MoreThan(new Date(Date.now() - REBUILD_JOB_TIMEOUT_MS)),
      },
    });
    if (running) {
      throw new BadRequestException(
        `A rebuild of ${from.name} is already running (operation ${running.id}). ` +
          'Follow it, or run again once it has finished to continue what it did not.',
      );
    }
  }

  /**
   * One application at a time, recording where each got to. Never rolls back:
   * a partial rebuild is an honest state that a re-run continues from.
   */
  async execute(
    userId: string,
    fromId: string,
    toId: string,
    opts: {
      includeStopped?: boolean;
      force?: boolean;
      mode?: RebuildMode;
      onProgress?: (done: RebuildResultApp[]) => Promise<void>;
    } = {},
  ): Promise<RebuildResult> {
    const plan = await this.planBetween(fromId, toId, opts.mode ?? 'workload');
    const blocking = blockingRefusals(plan, opts.force);
    if (blocking.length > 0) {
      throw new BadRequestException(blocking.join(' '));
    }

    const from = await this.mustFindCluster(fromId, 'from');
    const to = await this.mustFindCluster(toId, 'to');
    // Stops it being offered as a deploy target while its applications move.
    await this.markLost(from, to);
    const results: RebuildResultApp[] = [];

    for (const planned of plan.apps) {
      if (planned.blocked) {
        results.push({
          applicationId: planned.applicationId,
          name: planned.name,
          phase: 'skipped',
          error: planned.blocked,
        });
        await opts.onProgress?.(results);
        continue;
      }
      if (
        planned.status !== ApplicationStatus.RUNNING &&
        !opts.includeStopped
      ) {
        results.push({
          applicationId: planned.applicationId,
          name: planned.name,
          phase: 'skipped',
          error: `was ${planned.status} when the cluster was lost`,
        });
        await opts.onProgress?.(results);
        continue;
      }

      results.push(
        await this.rebuildOne(userId, planned.applicationId, from, to),
      );
      await opts.onProgress?.(results);
    }

    const movedPolicies = [
      ...(await this.repointClusterWidePolicies(fromId, to.id)),
      ...(await this.resumePoliciesPausedForTheLoss(to.id)),
    ];

    const attempted = results.filter((r) => r.phase !== 'skipped');
    return {
      from: plan.from.name,
      to: plan.to.name,
      apps: results,
      movedPolicies,
      complete:
        attempted.length > 0 &&
        attempted.every((r) => r.phase === 'reconciled'),
    };
  }

  /**
   * The scheduler pauses every policy whose cluster was deleted, and after a
   * platform restore that is every policy of the old control cluster, at the
   * first start of the new API. Moved onto the destination, the pause no
   * longer has a reason and the applications that came back would be
   * protected by nothing.
   */
  private async resumePoliciesPausedForTheLoss(
    toId: string,
  ): Promise<string[]> {
    const now = new Date();
    const onDestination = await this.policyRepo.find({
      where: { clusterId: toId },
    });
    const resumed: string[] = [];
    for (const policy of onDestination) {
      const fields = resumedOnLiveCluster(policy, now);
      if (!fields) continue;
      await this.policyRepo.update(
        { id: policy.id },
        { ...fields, nextRunAt: fields.nextRunAt ?? (null as never) },
      );
      resumed.push(
        `${policy.engineClass} schedule ${policy.id.slice(0, 8)} resumed`,
      );
    }
    return resumed;
  }

  /**
   * A cluster-scoped schedule cannot move with any single application, so it
   * moves once at the end. Left alone it keeps firing at a dead cluster and
   * the applications that just came back are protected by nothing.
   */
  private async repointClusterWidePolicies(
    fromId: string,
    toId: string,
  ): Promise<string[]> {
    const stranded = await this.policyRepo.find({
      where: { clusterId: fromId },
    });
    const moved: string[] = [];
    for (const policy of stranded) {
      await this.policyRepo.update({ id: policy.id }, { clusterId: toId });
      moved.push(`${policy.engineClass} schedule ${policy.id.slice(0, 8)}`);
    }
    if (moved.length > 0) {
      this.logger.log(
        `[rebuild] moved ${moved.length} schedule(s) off the lost cluster`,
      );
    }
    return moved;
  }

  /**
   * Re-pointed immediately before its own deploy, not for the whole set up
   * front: a failure partway then leaves the untouched ones honestly on the
   * lost cluster rather than claiming a destination they never reached.
   */
  private async rebuildOne(
    userId: string,
    applicationId: string,
    from: ClusterEntity,
    to: ClusterEntity,
  ): Promise<RebuildResultApp> {
    const app = await this.appRepo.findOne({ where: { id: applicationId } });
    if (!app) {
      return {
        applicationId,
        name: applicationId,
        phase: 'failed',
        error: 'the application row vanished mid-rebuild',
      };
    }
    const name = app.name;
    const phaseSoFar = this.phaseOf(app, to.id);
    let notes: string[] = [];

    try {
      if (!phaseSoFar) {
        // Writes its own phase: the decision and the phase that depends on it
        // commit together.
        await this.repoint(app, from, to, notes);
      }

      if (
        this.phaseRank(this.phaseOf(app, to.id)) < this.phaseRank('restored')
      ) {
        notes = [...notes, ...(await this.restoreData(app, to))];
        await this.setPhase(app, 'restored', to.id, undefined, notes);
      } else {
        notes = this.notesOf(app, to.id);
      }

      if (
        this.phaseRank(this.phaseOf(app, to.id)) < this.phaseRank('deployed')
      ) {
        const operation = await this.deploy.deploy(
          app.id,
          { useCurrentImage: true },
          userId,
        );
        await this.awaitDeploy(operation.id, name);
        await this.setPhase(app, 'deployed', to.id, undefined, notes);
      }

      // Only now: the pod already holds what it needed, and what would stay
      // on the row is a live credential for someone else's repository.
      await this.dataRestorer.forget(app.id);

      // Before the name moves, so the database is not published empty. Once
      // per rebuild; a load retried after a crash replaces the first rather
      // than adding to it.
      if (this.phaseRank(this.phaseOf(app, to.id)) < this.phaseRank('loaded')) {
        const loaded = await this.dataRestorer.loadDump(app.id);
        if (loaded) notes = [...notes, loaded];
        await this.setPhase(app, 'loaded', to.id, undefined, notes);
      }

      const endpointMoved = await this.repointEndpoints(app, from, to);

      // After the name, and allowed to fail the application: the image
      // neutralises `archive_command` when it restores, so a database that is
      // not re-armed comes back looking protected and shipping nothing. A note
      // on a `reconciled` application is a lie no re-run would ever revisit;
      // failing here keeps the phase at `loaded`, and the next run retries
      // this and only this.
      await this.rearmBackups(app, userId, notes);

      await this.setPhase(app, 'reconciled', to.id, undefined, notes);

      return {
        applicationId,
        name,
        phase: 'reconciled',
        endpointMoved,
        notes: notes.length > 0 ? notes : undefined,
      };
    } catch (err: any) {
      const message = err?.message ?? String(err);
      // The phase reached is kept and the error recorded beside it. Writing
      // `failed` over it ranked the application at zero, so the next run redid
      // the restore and the deploy on one already running.
      await this.setPhase(
        app,
        this.phaseOf(app, to.id) ?? 'failed',
        to.id,
        message,
        notes,
      );
      this.logger.error(`[rebuild] ${name}: ${message}`);
      return {
        applicationId,
        name,
        phase: 'failed',
        error: message,
        notes: notes.length > 0 ? notes : undefined,
      };
    }
  }

  /**
   * The base backup is not optional. Every WAL segment written between the
   * restore and the re-arm went to a no-op and has been recycled, so the old
   * base and its logs stop at the rebuild: without one taken now, nothing can
   * recover any moment after it.
   */
  private async rearmBackups(
    app: ApplicationEntity,
    userId: string,
    notes: string[],
  ): Promise<void> {
    const rearmed = await this.dataRestorer.rearm(app.id);
    if (!rearmed) return;
    await this.backupJobs.createOnDemand(userId, {
      policyId: rearmed.policyId,
    });
    notes.push(
      rearmed.continuous
        ? 'database: WAL shipping re-armed and a new base taken — the logs written ' +
            'while it was restoring were discarded and cannot be recovered from'
        : 'database: scheduled dumps resumed and a new dump taken',
    );
  }

  /**
   * `deploy()` only queues. Marking the phase on its return would call an
   * application rebuilt before its pod exists, and hide every failure that
   * appears at rollout.
   */
  private async awaitDeploy(operationId: string, name: string): Promise<void> {
    const deadline = Date.now() + DEPLOY_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, DEPLOY_POLL_MS));
      const operation = await this.operationRepo.findOne({
        where: { id: operationId },
      });
      if (!operation) continue;
      if (operation.status === OperationStatus.COMPLETED) return;
      if (
        operation.status === OperationStatus.FAILED ||
        operation.status === OperationStatus.CANCELLED
      ) {
        throw new Error(
          `the deploy ${operation.status.toLowerCase()}: ${operation.errorMessage ?? 'no reason recorded'}`,
        );
      }
    }
    throw new Error(
      `the deploy of ${name} had not finished after ${Math.round(DEPLOY_WAIT_MS / 60000)} minutes`,
    );
  }

  /**
   * Everything that names the lost cluster moves together — endpoints, catalog
   * install, backup policy — or what is left behind points at a dead cluster.
   */
  private async repoint(
    app: ApplicationEntity,
    from: ClusterEntity,
    to: ClusterEntity,
    notes: string[],
  ): Promise<EndpointMoves> {
    // Decided here, while the rows still name the source. Every column the
    // classification reads is one this method is about to overwrite.
    const moves = await this.planEndpointMoves(app, from, to);

    // Released while the row still names the record and the zone that owns it.
    for (const [endpointId, move] of Object.entries(moves)) {
      if (move.to === move.from) continue;
      await this.endpointReconciliation.releaseDnsRecord(endpointId);
    }

    const toZone = await this.destinationZoneFor(app, to);
    const keptAName = Object.values(moves).some((m) => m.to === m.from);
    if (!toZone && keptAName) {
      notes.push(
        'the destination has no assignment for this zone, so the published ' +
          'names were kept as they were',
      );
    }

    const catalogInstallId = (app.metadata as Record<string, string> | null)
      ?.catalogInstallId;
    const metadata = this.ledgerFor(app, 'repointed', to.id, {
      from: from.id,
      endpoints: moves,
    });

    // One transaction, because the phase and the facts the phase was decided
    // from must survive or fail together: a crash between them leaves an
    // endpoint already mutated and no record of what it used to be.
    await this.dataSource.transaction(async (tx: EntityManager) => {
      // A node name from the lost cluster would become a nodeSelector nothing
      // satisfies. The plan refuses these, so reaching here means it was cleared.
      await tx.update(
        ApplicationEntity,
        { id: app.id },
        {
          clusterId: to.id,
          dedicatedNodeName: null as never,
          metadata: metadata as never,
        },
      );

      for (const [endpointId, move] of Object.entries(moves)) {
        await tx.update(
          AppEndpointEntity,
          { id: endpointId },
          {
            clusterId: to.id,
            // Its fallback address for the zone reconciler is the dead master.
            ...(toZone ? { clusterDnsZoneId: toZone.id } : {}),
            ...this.invalidatedByMove(move),
          },
        );
      }

      if (catalogInstallId) {
        await tx.update(
          CatalogInstallEntity,
          { id: catalogInstallId },
          { clusterId: to.id },
        );
      }

      // Otherwise the application comes back and stops being backed up: the
      // schedule keeps firing at a machine that does not answer.
      await tx
        .createQueryBuilder()
        .update(BackupPolicyEntity)
        .set({ clusterId: to.id })
        .where(`"scopeSelector"->'applicationIds' @> :needle::jsonb`, {
          needle: JSON.stringify([app.id]),
        })
        .execute();
    });

    app.clusterId = to.id;
    app.dedicatedNodeName = null;
    app.metadata = metadata as ApplicationEntity['metadata'];
    return moves;
  }

  /**
   * Cleared whether or not the name changed. `reconcileDnsRecord` prefers a
   * stored `dnsRecordValue` over the cluster's own master address, so a value
   * left behind pins a custom domain to the lost cluster's IP — and the zone
   * sweep then defends it as the desired state. `app-migration` already drops
   * it for the same reason.
   */
  private invalidatedByMove(move: EndpointMove): Partial<AppEndpointEntity> {
    const common = {
      dnsRecordValue: null as never,
      reconciliationStatus: ReconciliationStatus.DRIFT,
    };
    if (move.to === move.from) return common;
    return {
      ...common,
      fqdn: move.to,
      // Everything else derived from the old name, so it is minted again.
      dnsRecordId: null as never,
      wildcardCertificateId: null,
      sanCertificateId: null,
      tlsSecretName: null as never,
      syncedDomain: null as never,
    };
  }

  /**
   * Neither shape leaves an application running on an empty volume: a database
   * boots recovering, a volume is filled before its container may start.
   */
  private async restoreData(
    app: ApplicationEntity,
    to: ClusterEntity,
  ): Promise<string[]> {
    const outcomes = await this.dataRestorer.restoreInto(app, to);
    for (const outcome of outcomes) {
      this.logger.log(
        outcome.kind === 'empty'
          ? `[rebuild] ${app.slug} ${outcome.what}: ${outcome.why}`
          : `[rebuild] ${app.slug} ${outcome.what}: recovering from ${outcome.from}`,
      );
    }
    return outcomes
      .filter((o) => o.kind === 'empty')
      .map((o) => `${o.what}: ${(o as { why: string }).why}`);
  }

  /**
   * A Flui-derived hostname names its cluster, so it cannot be carried over.
   * Computing the new one is not the job — writing it and reconciling is: an
   * earlier version returned the string and left both applications answering
   * at no hostname at all.
   */
  private async repointEndpoints(
    app: ApplicationEntity,
    from: ClusterEntity,
    to: ClusterEntity,
  ): Promise<RebuildResultApp['endpointMoved']> {
    const endpoints = await this.endpointRepo.find({
      where: { applicationId: app.id },
    });
    if (endpoints.length === 0) return undefined;

    // The ledger holds what `repoint` decided before it mutated anything. A run
    // whose repoint predates the ledger falls back to deciding now, which is
    // sound only because the source is passed in rather than read off the row.
    const moves =
      this.movesOf(app, to.id) ?? (await this.planEndpointMoves(app, from, to));
    // A resumed run skips `repoint`, so this can still name the lost cluster —
    // whose master is the zone reconciler's fallback address.
    const toZone = await this.destinationZoneFor(app, to);

    const moved: EndpointMove[] = [];
    for (const endpoint of endpoints) {
      const move = moves[endpoint.id] ?? {
        from: endpoint.fqdn,
        to: endpoint.fqdn,
      };
      // Whether the rename still has to happen, not whether one was decided:
      // on a first run `repoint` applied it already.
      const pending = endpoint.fqdn !== move.to;

      if (pending && move.to !== move.from) {
        // The old record first, while the row still names it.
        await this.endpointReconciliation.releaseDnsRecord(endpoint.id);
      }
      const zoneStale = !!toZone && endpoint.clusterDnsZoneId !== toZone.id;
      if (pending || endpoint.dnsRecordValue || zoneStale) {
        await this.endpointRepo.update(
          { id: endpoint.id },
          {
            ...this.invalidatedByMove(move),
            ...(zoneStale ? { clusterDnsZoneId: toZone.id } : {}),
          },
        );
      }
      if (move.to !== move.from) moved.push(move);

      // Not optional: without it the application answers at no name at all.
      await this.endpointReconciliation.reconcile(endpoint.id);
    }
    return moved.length > 0 ? moved : undefined;
  }

  /**
   * Only a name Flui derived is re-derived. A string replacement assumed
   * `<slug>.<cluster>.<two-label zone>` — the fixture's shape — and would
   * mangle a custom hostname, which is worse than leaving one that worked.
   *
   * The source is passed in, never read from the endpoint: `repoint` overwrites
   * both `clusterId` and `clusterDnsZoneId`, so a classification that consulted
   * them compared the destination's name against the source's and concluded
   * every generated hostname was a custom one.
   *
   * Known gap: `tenancySubdomain` is not reproduced here, so a tenancy name is
   * classified custom and kept. Safe, and visible in the result.
   */
  private async planEndpointMoves(
    app: ApplicationEntity,
    from: ClusterEntity,
    to: ClusterEntity,
  ): Promise<EndpointMoves> {
    const endpoints = await this.endpointRepo.find({
      where: { applicationId: app.id },
    });
    const toZone = await this.destinationZoneFor(app, to);
    const moves: EndpointMoves = {};

    for (const endpoint of endpoints) {
      moves[endpoint.id] = {
        from: endpoint.fqdn,
        to: await this.derivedTarget(endpoint, app, from, to, toZone),
      };
    }
    return moves;
  }

  /** The old name back means "not ours to rename". */
  private async derivedTarget(
    endpoint: AppEndpointEntity,
    app: ApplicationEntity,
    from: ClusterEntity,
    to: ClusterEntity,
    toZone: ClusterDnsZoneEntity | null,
  ): Promise<string> {
    if (!toZone && endpoint.hostnameMode !== HostnameMode.IP) {
      return endpoint.fqdn;
    }
    try {
      const fromZone = await this.sourceZoneFor(endpoint, from);
      const derived = this.endpointMode.generateFqdn(
        endpoint.hostnameMode,
        app.slug,
        from,
        fromZone,
      );
      if (derived !== endpoint.fqdn) return endpoint.fqdn;
      return this.endpointMode.generateFqdn(
        endpoint.hostnameMode,
        app.slug,
        to,
        toZone,
      );
    } catch {
      // `generateFqdn` refuses rather than guesses; keeping the name is the
      // safe half of that refusal.
      return endpoint.fqdn;
    }
  }

  /**
   * The endpoint's own assignment when it still names the source, otherwise the
   * source's assignment for the same zone — never "any assignment on that
   * cluster", which picks arbitrarily when a cluster serves several.
   */
  private async sourceZoneFor(
    endpoint: AppEndpointEntity,
    from: ClusterEntity,
  ): Promise<ClusterDnsZoneEntity | null> {
    const recorded = endpoint.clusterDnsZoneId
      ? await this.zoneAssignmentRepo.findOne({
          where: { id: endpoint.clusterDnsZoneId },
          relations: ['dnsZone'],
        })
      : null;
    if (recorded?.clusterId === from.id) return recorded;

    const zoneName = recorded?.dnsZone?.zoneName;
    if (!zoneName) return recorded;
    const assignments = await this.zoneAssignmentRepo.find({
      where: { clusterId: from.id },
      relations: ['dnsZone'],
    });
    return (
      assignments.find((a) => a.dnsZone?.zoneName === zoneName) ?? recorded
    );
  }

  /** Matched on the zone the endpoint already publishes under, not on order. */
  private async destinationZoneFor(
    app: ApplicationEntity,
    to: ClusterEntity,
  ): Promise<ClusterDnsZoneEntity | null> {
    const assignments = await this.zoneAssignmentRepo.find({
      where: { clusterId: to.id },
      relations: ['dnsZone'],
    });
    if (assignments.length <= 1) return assignments[0] ?? null;

    const endpoints = await this.endpointRepo.find({
      where: { applicationId: app.id },
    });
    for (const endpoint of endpoints) {
      const match = assignments.find(
        (a) =>
          a.dnsZone?.zoneName &&
          endpoint.fqdn.endsWith(`.${a.dnsZone.zoneName}`),
      );
      if (match) return match;
    }
    return assignments[0] ?? null;
  }

  /**
   * Scoped to the destination the ledger names. A cluster rebuilt once carries
   * `reconciled` forever, and read without that check a second rebuild — onto a
   * different cluster — looked like a resume of the first: `repoint` skipped,
   * so the application stayed on the cluster that had just been lost.
   */
  private phaseOf(
    app: ApplicationEntity,
    toId?: string,
  ): RebuildPhase | undefined {
    return this.ledgerOf(app, toId)?.phase;
  }

  private ledgerOf(
    app: ApplicationEntity,
    toId?: string,
  ):
    | {
        phase?: RebuildPhase;
        to?: string;
        endpoints?: EndpointMoves;
        notes?: string[];
      }
    | undefined {
    const ledger = (app.metadata as Record<string, unknown> | undefined)
      ?.rebuild as
      | {
          phase?: RebuildPhase;
          to?: string;
          endpoints?: EndpointMoves;
          notes?: string[];
        }
      | undefined;
    if (!ledger) return undefined;
    if (toId && ledger.to && ledger.to !== toId) return undefined;
    return ledger;
  }

  private phaseRank(phase?: RebuildPhase | 'skipped'): number {
    switch (phase) {
      case 'repointed':
        return 1;
      case 'restored':
        return 2;
      case 'deployed':
        return 3;
      case 'loaded':
        return 4;
      case 'reconciled':
        return 5;
      default:
        return 0;
    }
  }

  private notesOf(app: ApplicationEntity, toId?: string): string[] {
    return this.ledgerOf(app, toId)?.notes ?? [];
  }

  /**
   * One column by id, never the entity: this object was loaded at the start of
   * the turn and everything since wrote through its own copy. Saving it whole
   * put a live S3 credential back on both applications after `forget()`.
   */
  private async setPhase(
    app: ApplicationEntity,
    phase: RebuildPhase,
    toId: string,
    error?: string,
    notes?: string[],
  ): Promise<void> {
    const fresh = await this.appRepo.findOne({
      where: { id: app.id },
      select: { id: true, metadata: true } as never,
    });
    if (fresh?.metadata) app.metadata = fresh.metadata;
    const metadata = this.ledgerFor(app, phase, toId, { error, notes });
    await this.appRepo.update({ id: app.id }, { metadata: metadata as never });
    // Kept in step so the phase checks in `rebuildOne` read what was written.
    app.metadata = metadata as ApplicationEntity['metadata'];
  }

  /**
   * Rewritten whole at every phase, so what `repoint` decided is carried
   * forward explicitly — a blind merge would also carry a failed run's `error`
   * into the phases that came after it.
   */
  private ledgerFor(
    app: ApplicationEntity,
    phase: RebuildPhase,
    toId: string,
    extra: {
      from?: string;
      endpoints?: EndpointMoves;
      error?: string;
      notes?: string[];
    },
  ): Record<string, unknown> {
    const metadata = ((app.metadata ?? {}) as Record<string, unknown>) ?? {};
    const previous = (metadata.rebuild ?? {}) as {
      from?: string;
      endpoints?: EndpointMoves;
    };
    const from = extra.from ?? previous.from;
    const endpoints = extra.endpoints ?? previous.endpoints;
    metadata.rebuild = {
      to: toId,
      phase,
      at: new Date().toISOString(),
      ...(from ? { from } : {}),
      ...(endpoints ? { endpoints } : {}),
      ...(extra.notes?.length ? { notes: extra.notes } : {}),
      ...(extra.error ? { error: extra.error } : {}),
    };
    return metadata;
  }

  private movesOf(
    app: ApplicationEntity,
    toId?: string,
  ): EndpointMoves | undefined {
    return this.ledgerOf(app, toId)?.endpoints;
  }

  /** What stops it, separated from what the person should know first. */
  private async planApp(
    app: ApplicationEntity,
    toId: string,
  ): Promise<RebuildPlanApp> {
    const warnings: string[] = [];
    let blocked: string | undefined;

    // Left in place it becomes a nodeSelector nothing satisfies, and the pod
    // waits forever instead of failing.
    if (app.dedicatedNodeName) {
      blocked =
        `pinned to node "${app.dedicatedNodeName}", which does not exist on the ` +
        'destination';
    }

    if (app.status !== ApplicationStatus.RUNNING) {
      warnings.push(
        `was ${app.status}, not running, when the cluster was lost — skipped ` +
          'unless asked for',
      );
    }
    if (app.persistenceScope === 'dedicated') {
      warnings.push(
        'stores on the node-local class: the destination must have `flui-local`, ' +
          'or its claims never bind',
      );
    }

    // The same code that will do it, so the plan cannot promise data the
    // rebuild does not restore. Both halves: silence used to mean both "this
    // comes back" and "there is no data", on the screen where that is the
    // whole question.
    const restores: string[] = [];
    for (const outcome of await this.dataRestorer.preview(app)) {
      if (outcome.kind === 'empty') {
        warnings.push(`${outcome.what}: ${outcome.why}`);
      } else {
        restores.push(`${outcome.what}: from ${outcome.from}`);
      }
    }

    return {
      applicationId: app.id,
      name: app.name,
      slug: app.slug,
      status: app.status,
      blocked,
      warnings,
      restores,
      phase: this.phaseOf(app, toId),
    };
  }

  /**
   * Summed for the whole set: each may fit alone while the set does not, and
   * the rebuild would discover it with half the applications moved.
   */
  private async planCapacity(
    to: ClusterEntity,
    apps: ApplicationEntity[],
  ): Promise<RebuildPlan['capacity']> {
    if (!to.kubeconfigEncrypted) {
      throw new Error('the destination has no kubeconfig');
    }
    const kubeconfig = this.encryption.decrypt(to.kubeconfigEncrypted);
    // Millicores and MiB already. Converting again read a 2-core node as
    // 2000000m and a 3.7Gi one as 0Mi, refusing every rebuild.
    const allocatable = await this.k8s.getNodeAllocatable(kubeconfig);
    // Allocatable is the size of the cluster, not the room in it.
    const reserved = (await this.reservations?.on(to.id)) ?? [];
    const requested = await this.k8s.getPodResourceRequests(kubeconfig);
    const held = outstanding(reserved, requested.byNamespace);

    let cpu = 0;
    let memory = 0;
    let setAside = 0;
    for (const app of apps) {
      const r = app.resources as
        | {
            cpu?: { request?: string };
            memory?: { limit?: string; request?: string };
          }
        | undefined;
      const replicas = app.replicas ?? 1;
      cpu += parseCpuMillis(r?.cpu?.request) * replicas;
      memory += parseMemoryMi(r?.memory?.limit) * replicas;
      setAside +=
        parseMemoryMi(r?.memory?.request ?? r?.memory?.limit) * replicas;
    }

    const availableCpuMillis = Math.max(
      allocatable.cpu - requested.cpu - held.cpu,
      0,
    );
    const availableMemoryMi = Math.max(
      allocatable.memory - requested.memory - held.memory,
      0,
    );
    return {
      requiredCpuMillis: cpu,
      requiredMemoryMi: memory,
      requestedMemoryMi: setAside,
      availableCpuMillis,
      availableMemoryMi,
      fits: cpu <= availableCpuMillis && memory <= availableMemoryMi,
    };
  }

  /**
   * A call that throws, not a listing: `[]` means the same for an unreachable
   * cluster and an empty one. Bounded, because a powered-off host swallows the
   * packets and the kernel takes 133s to give up — measured.
   *
   * `refused` is proof the cluster is not serving. `silent` is not: a
   * partitioned control plane sees the same thing while the applications there
   * keep writing, so the caller is told which it got.
   */
  private async probeSource(
    cluster: ClusterEntity,
  ): Promise<'answering' | 'refused' | 'silent'> {
    if (!cluster.kubeconfigEncrypted) return 'refused';
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'silent'>((resolve) => {
      timer = setTimeout(() => resolve('silent'), REACHABILITY_PROBE_MS);
    });
    try {
      return await Promise.race([
        this.k8s
          .getNodeAllocatable(kubeconfig)
          .then(() => 'answering' as const)
          .catch(() => 'refused' as const),
        deadline,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** `DELETED` would claim a decision nobody made; `READY` keeps it in every
   * deploy picker. A row somebody already retired keeps saying so. */
  private async markLost(
    from: ClusterEntity,
    to: ClusterEntity,
  ): Promise<void> {
    if (!isRetired(from)) {
      await this.clusterRepo.update(
        { id: from.id },
        { status: ClusterStatus.LOST },
      );
    }
    await this.retractWildcards(from, to);
  }

  /**
   * The moment a cluster is known to be gone is the moment its `*.<cluster>`
   * stops being true. Left up it answers every name under it with the address
   * of a machine that is off — measured after rebuilding workload-cluster-2 —
   * and a later cluster taking that name finds the wildcard already occupied.
   *
   * Best effort: the applications matter more than the record, and a rebuild
   * must not fail because a DNS provider was briefly unreachable.
   */
  private async retractWildcards(
    from: ClusterEntity,
    to: ClusterEntity,
  ): Promise<void> {
    const assignments = await this.zoneAssignmentRepo.find({
      where: { clusterId: from.id },
      relations: ['dnsZone', 'cluster'],
    });
    const kept = await this.zoneAssignmentRepo.find({
      where: { clusterId: to.id },
    });
    for (const assignment of assignments) {
      if (!assignment.dnsZone) continue;
      // A control rebuilt on the same machine, or under the same name, owns
      // the very record the old one published: withdrawing it takes down the
      // installation that is doing the restoring.
      const sameRecord =
        kept.some((k) => k.dnsZoneId === assignment.dnsZoneId) &&
        (from.name === to.name ||
          (!!from.masterIpAddress &&
            from.masterIpAddress === to.masterIpAddress));
      if (sameRecord) continue;
      try {
        await this.zoneReconciliation.retractClusterWildcardRecord(
          assignment,
          assignment.dnsZone,
        );
      } catch (err) {
        this.logger.warn(
          `[rebuild] could not withdraw the wildcard of ${from.name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private async mustFindCluster(
    id: string,
    side: 'from' | 'to',
  ): Promise<ClusterEntity> {
    const cluster = await this.clusterRepo.findOne({ where: { id } });
    if (!cluster) {
      throw new BadRequestException(`No cluster ${id} for --${side}`);
    }
    return cluster;
  }
}

/** One step per application the run will attempt, in the order it takes them. */
export function rebuildAppSteps(
  apps: Array<{ name: string }>,
): Array<{ step: OperationStep; description: string; weight: number }> {
  const weight = apps.length ? 100 / apps.length : 100;
  return apps.map((app) => ({
    step: OperationStep.REBUILD_APPLICATIONS,
    description: `Bringing back ${app.name}`,
    weight,
  }));
}
