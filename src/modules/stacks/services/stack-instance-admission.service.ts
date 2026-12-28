import { HttpException, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  JsonContains,
  Not,
} from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { advisoryKey } from '../../common/leadership/advisory-lock';
import { ClustersService } from '../../infrastructure/clusters/clusters.service';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { InstanceReservationsService } from '../../infrastructure/clusters/services/instance-reservations.service';
import { ProjectEntity } from '../../projects/entities/project.entity';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../../sandbox/entities/sandbox-tenant.entity';
import {
  DEFAULT_INSTANCE_HOURS,
  InstanceLimits,
  forkLimits,
  forkShare,
  limitsFor,
  setBy,
} from '../core/instance-limits.core';
import {
  ClusterRoom,
  InstanceNeed,
  NeedMember,
  hasRoom,
  needOf,
  outstanding,
  tooLarge,
} from '../core/instance-room.core';
import { StackInstanceState } from '../core/stack-instance-state.core';
import {
  StackInstanceEntity,
  StackInstanceOrigin,
} from '../entities/stack-instance.entity';
import { StackEntity } from '../entities/stack.entity';
import {
  NewStackInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import {
  STACK_INSTANCE_CLUSTER_CODE,
  STACK_INSTANCE_DISK_CODE,
  STACK_INSTANCE_GUEST_AREA_CODE,
  STACK_INSTANCE_LIMIT_CODE,
  STACK_INSTANCE_NO_ROOM_CODE,
  STACK_INSTANCE_OPEN_CODE,
  STACK_INSTANCE_TOO_LARGE_CODE,
  STACK_INSTANCE_TOO_LONG_CODE,
  instanceLeaving,
  instanceNotFound,
  stackConflict,
  stackNotFound,
} from '../stack-errors';
import { InstanceDiskService } from './instance-disk.service';
import { StackInstanceSettingsService } from './stack-instance-settings.service';

export interface InstanceRequest
  extends Omit<NewStackInstance, 'expiresAt' | 'reserved' | 'ceiling'> {
  /** When not said, what its stack says, or three days, or less if the limits say less. */
  expiresAt?: Date;
  /** What it will run. The applications of the stack, as they are, when not given. */
  components?: NeedMember[];
}

/** What asking for an instance now would be answered. */
export interface InstanceForecast {
  limits: InstanceLimits;
  /** The instances there are already, which the limits count. */
  counted: { stack: number; project: number; installation: number };
  need: InstanceNeed;
  /** Null when it was not looked for, because the cluster takes nothing. */
  room: 'now' | 'new_server' | 'none' | null;
  expiresAt: Date;
  /** The refusals, all of them and not only the first. */
  blocked: Array<{ code: string; message: string }>;
}

type Placement = 'fits' | 'grows';

/** The limits in force, and whose each one is. */
interface Bounds {
  limits: InstanceLimits;
  of: (key: 'maxHours' | 'openAddresses') => string;
}

interface Counted {
  of: string;
  open: number;
  most: number;
}

interface Weighed {
  stack: StackEntity;
  need: InstanceNeed;
  /** Whether this cluster was found able to hold a ceiling on the disk. */
  disk: boolean;
}

const HOUR = 3_600_000;
/** One at a time in the whole installation: one of the limits is its own. */
const ADMISSION_LOCK = 'stack-instance-admission';
/** What an abandoned instance left is on record, and holds no place in the count. */
const NOT_COUNTED = [StackInstanceState.REMOVED, StackInstanceState.ABANDONED];

/**
 * The only way to a new temporary instance. Slow reads, of the cluster and of
 * scaling, are made with nothing held; counting, weighing and recording are
 * then one short transaction, so two requests at once cannot both take the
 * last place or the last room.
 */
@Injectable()
export class StackInstanceAdmissionService {
  private readonly logger = new Logger(StackInstanceAdmissionService.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly instances: StackInstancesRepository,
    private readonly settings: StackInstanceSettingsService,
    private readonly clusters: ClustersService,
    private readonly reservations: InstanceReservationsService,
    private readonly disk: InstanceDiskService,
  ) {}

  async request(
    input: InstanceRequest,
  ): Promise<{ instance: StackInstanceEntity; created: boolean }> {
    const { manager } = this.db;
    const known = await this.alreadyAsked(manager, input);
    if (known) return { instance: known, created: false };

    const stack = await manager.findOne(StackEntity, {
      where: { id: input.stackId, deletedAt: IsNull() },
    });
    if (!stack) throw stackNotFound();
    await this.assertNotGuestArea(manager, stack.projectId);
    await this.assertClusterReady(manager, input.clusterId);
    const need = needOf(
      input.components ?? (await this.componentsOf(manager, stack.id)),
    );
    const { diskMustHold } = await this.assertAllowed(
      manager,
      input,
      stack,
      need,
    );
    if (diskMustHold) await this.disk.assertCanHold(input.clusterId);
    const weighed = { stack, need, disk: diskMustHold };

    const recorded = await this.record(input, weighed);
    if (recorded) return recorded;
    const { placement, why } = await this.askScaling(input.clusterId, need);
    if (diskMustHold && placement === 'grows') {
      throw diskOnOneServer();
    }
    const second = placement && (await this.record(input, weighed, placement));
    if (second) return second;
    throw noRoom(need, why);
  }

  /** The questions of `request`, asked one by one with nothing recorded or held. */
  async foresee(
    input: Pick<InstanceRequest, 'stackId' | 'clusterId' | 'expiresAt'> & {
      fork?: boolean;
      /** False for one anybody may open. What its stack says when left out. */
      signIn?: boolean;
    },
  ): Promise<InstanceForecast> {
    const { manager } = this.db;
    const { clusterId, expiresAt } = input;
    const stack = await manager.findOne(StackEntity, {
      where: { id: input.stackId, deletedAt: IsNull() },
    });
    if (!stack) throw stackNotFound();
    const blocked: InstanceForecast['blocked'] = [];
    const passes = async (ask: () => unknown): Promise<boolean> => {
      try {
        await ask();
        return true;
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        const { code } = error.getResponse() as { code: string };
        blocked.push({ code, message: error.message });
        return false;
      }
    };
    const need = needOf(await this.componentsOf(manager, stack.id));
    const { fork } = input;
    const bounds = await this.boundsOf(manager, stack.projectId, fork);
    const { limits } = bounds;
    const counts = await this.countsFor(manager, stack, limits, fork);
    const { signIn = fork || stack.instanceDefaults?.signIn } = input;
    await passes(() => this.assertNotGuestArea(manager, stack.projectId));
    await passes(() => assertLifetimeOf(bounds, stack, expiresAt, fork));
    await passes(() => signIn === false && assertMayOpen(bounds));
    await passes(() => assertSize(need, limits));
    await passes(() => assertPlace(counts));
    let room: InstanceForecast['room'] = null;
    if (await passes(() => this.assertClusterReady(manager, clusterId))) {
      if (limits.diskMustHold) {
        await passes(() => this.disk.assertCanHold(clusterId));
      }
      await passes(async () => {
        const free = await this.readRoom(clusterId);
        const held = await this.reservations.on(clusterId);
        const taken = outstanding(held, free.used.byNamespace);
        if (hasRoom(free, taken, need)) {
          room = 'now';
          return;
        }
        room = 'none';
        const { placement, why } = await this.askScaling(clusterId, need);
        const elsewhere =
          placement === 'fits' && hasRoom(free, taken, need, placement);
        if (!elsewhere && placement !== 'grows') throw noRoom(need, why);
        if (!elsewhere && limits.diskMustHold) throw diskOnOneServer();
        room = elsewhere ? 'now' : 'new_server';
      });
    }
    const [ofInstallation, ofProject, ofStack] = counts
      .map((c) => c.open)
      .reverse();
    return {
      limits,
      counted: {
        stack: ofStack,
        project: ofProject,
        installation: ofInstallation,
      },
      need,
      room,
      expiresAt: expiresAt ?? defaultExpiry(limits, stack),
      blocked,
    };
  }

  /**
   * For one that is no longer being prepared: the room it was promised is not
   * held since. One that sleeps needs what it ran when it fell asleep.
   */
  async assertRoomAgain(instance: StackInstanceEntity): Promise<void> {
    const { manager } = this.db;
    const { id, clusterId, stackId, asleep } = instance;
    await this.assertClusterReady(manager, clusterId);
    const all = await manager.find(ApplicationEntity, {
      where: { stackInstanceId: id, deletedAt: IsNull() },
    });
    const own = asleep
      ? all
          .filter((a) => asleep.copies[a.id])
          .map((a) => ({ ...a, replicas: asleep.copies[a.id] }))
      : all;
    if (asleep && !own.length) return;
    const missing = own.length
      ? own.filter((a) => a.status !== ApplicationStatus.RUNNING)
      : await this.componentsOf(manager, stackId);
    if (!missing.length) return;
    const need = needOf(missing);
    const { placement, why } = await this.askScaling(clusterId, need, id);
    if (placement === 'fits') return;
    if (placement === 'grows' && !instance.ceiling?.diskMustHold) return;
    throw noRoom(need, why);
  }

  /** From its creation, so it cannot be kept forever one extension at a time. */
  async extend(id: string, expiresAt: Date): Promise<void> {
    const instance = await this.instances.findById(id);
    if (!instance?.projectId) throw instanceNotFound();
    const bounds = await this.boundsOf(
      this.db.manager,
      instance.projectId,
      isOfFork(instance.origin),
    );
    assertLifetime(bounds, instance.createdAt, expiresAt);
    if (instance.settings?.signIn === false && expiresAt > instance.expiresAt) {
      assertMayOpen(bounds);
    }
    if (!(await this.instances.extend(id, expiresAt))) throw instanceLeaving();
  }

  async limitsOf(
    manager: EntityManager,
    projectId: string,
    fork = false,
  ): Promise<InstanceLimits> {
    return (await this.boundsOf(manager, projectId, fork)).limits;
  }

  async boundsOf(
    manager: EntityManager,
    projectId: string,
    fork = false,
  ): Promise<Bounds> {
    const [installation, project] = await Promise.all([
      this.settings.installation(manager),
      manager.findOne(ProjectEntity, { where: { id: projectId } }),
    ]);
    const limits = limitsFor(installation, project?.instanceLimits);
    const own = fork ? forkLimits(limits) : limits;
    return {
      limits: own,
      of: (key) =>
        own[key] === limits[key]
          ? setBy(key, installation, project?.instanceLimits)
          : 'pull requests of other repositories',
    };
  }

  /** Null when there is no room as things are. */
  private async record(
    input: InstanceRequest,
    { stack, need, disk }: Weighed,
    placement?: Placement,
  ): Promise<{ instance: StackInstanceEntity; created: boolean } | null> {
    // The database's clock, which is the one the rows are written with.
    const [{ now: since }] = await this.db.manager.query('SELECT now() AS now');
    const room = await this.readRoom(input.clusterId);
    const { components: _, ...asked } = input;
    return this.db.transaction(async (manager) => {
      await manager.query(
        'SELECT pg_advisory_xact_lock($1, $2)',
        advisoryKey(ADMISSION_LOCK),
      );
      const known = await this.alreadyAsked(manager, input);
      if (known) return { instance: known, created: false };
      const limits = await this.assertAllowed(manager, input, stack, need);
      if (limits.diskMustHold && !disk) {
        throw stackConflict(
          STACK_INSTANCE_DISK_CODE,
          'The limits of temporary instances changed while this one was being asked for. Try again.',
        );
      }
      const held = await this.reservations.on(input.clusterId, {
        manager,
        since,
      });
      const taken = outstanding(held, room.used.byNamespace);
      const roomNow = hasRoom(
        room,
        taken,
        need,
        placement === 'fits' ? placement : null,
      );
      if (!roomNow && placement !== 'grows') return null;
      return this.instances.open(
        {
          ...asked,
          expiresAt: input.expiresAt ?? defaultExpiry(limits, stack),
          reserved: {
            cpuMillicores: need.cpuMillicores,
            memoryMi: need.memoryMi,
            ...(roomNow ? {} : { onNewServer: true as const }),
          },
          ceiling: {
            cpuMillicores: limits.cpuMillicores,
            memoryMi: limits.memoryMi,
            storageMi: limits.storageMi,
            diskMustHold: limits.diskMustHold,
          },
        },
        manager,
      );
    });
  }

  private alreadyAsked(
    manager: EntityManager,
    { stackId, originKey }: InstanceRequest,
  ): Promise<StackInstanceEntity | null> {
    if (!originKey) return Promise.resolve(null);
    return manager.findOne(StackInstanceEntity, {
      where: { stackId, originKey, cleaningSince: IsNull() },
    });
  }

  private async assertAllowed(
    manager: EntityManager,
    input: InstanceRequest,
    stack: StackEntity,
    need: InstanceNeed,
  ): Promise<InstanceLimits> {
    const fork = isOfFork(input.origin);
    const bounds = await this.boundsOf(manager, stack.projectId, fork);
    const { limits } = bounds;
    assertLifetimeOf(bounds, stack, input.expiresAt, fork);
    if (input.settings?.signIn === false) assertMayOpen(bounds);
    assertSize(need, limits);
    assertPlace(await this.countsFor(manager, stack, limits, fork));
    return limits;
  }

  private async countsFor(
    manager: EntityManager,
    stack: StackEntity,
    limits: InstanceLimits,
    fork = false,
  ): Promise<Counted[]> {
    const state = Not(In(NOT_COUNTED));
    const ofForks = { origin: JsonContains({ pullRequest: { fork: true } }) };
    const counted: Array<[object, number, string]> = [
      ...(fork
        ? ([
            [
              { stackId: stack.id, ...ofForks },
              forkShare(limits),
              'For pull requests of other repositories this stack',
            ],
          ] as Array<[object, number, string]>)
        : []),
      [{ stackId: stack.id }, limits.perStack, 'This stack'],
      [{ projectId: stack.projectId }, limits.perProject, 'This project'],
      [{}, limits.perInstallation, 'This installation'],
    ];
    const counts: Counted[] = [];
    for (const [where, most, of] of counted) {
      const open = await manager.count(StackInstanceEntity, {
        where: { ...where, state },
      });
      counts.push({ of, open, most });
    }
    return counts;
  }

  /** A guest's area is one space with a quota of its own; a second one would escape it. */
  private async assertNotGuestArea(
    manager: EntityManager,
    projectId: string,
  ): Promise<void> {
    const area = await manager.findOne(SandboxTenantEntity, {
      where: { projectId, state: Not(SandboxTenantState.EXPIRED) },
    });
    if (!area) return;
    throw stackConflict(
      STACK_INSTANCE_GUEST_AREA_CODE,
      'Temporary instances are not available in a trial area.',
    );
  }

  private async assertClusterReady(
    manager: EntityManager,
    clusterId: string,
  ): Promise<void> {
    const cluster = await manager.findOne(ClusterEntity, {
      where: { id: clusterId },
    });
    if (cluster?.status === ClusterStatus.READY) return;
    throw stackConflict(
      STACK_INSTANCE_CLUSTER_CODE,
      cluster
        ? `The cluster ${cluster.name} is not ready (${cluster.status}), so nothing new can be put on it.`
        : 'This cluster does not exist.',
    );
  }

  private componentsOf(
    manager: EntityManager,
    stackId: string,
  ): Promise<ApplicationEntity[]> {
    return manager.find(ApplicationEntity, {
      where: { stackId, stackInstanceId: IsNull(), deletedAt: IsNull() },
    });
  }

  /** Unknown is not empty: without an answer nothing new is promised. */
  private async readRoom(clusterId: string): Promise<ClusterRoom> {
    try {
      return (await this.clusters.readRoom(clusterId)).room;
    } catch (error) {
      this.logger.warn(
        `Room of cluster ${clusterId} not read: ${(error as Error).message}`,
      );
      throw clusterSilent();
    }
  }

  private async askScaling(
    clusterId: string,
    need: InstanceNeed,
    instanceId?: string,
  ): Promise<{ placement: Placement | null; why: string }> {
    const check = await this.clusters.checkResourceAvailability(
      clusterId,
      need.cpuMillicores,
      need.peakMemoryMi,
      1,
      null,
      instanceId,
    );
    const free = `Free now: ${check.available.cpu} of CPU and ${check.available.memory} of memory.`;
    if (!check.canDeploy) {
      return { placement: null, why: check.reasonMessage ?? free };
    }
    return {
      placement: check.reason === 'autoscaling_pending' ? 'grows' : 'fits',
      why: `The room there was has just been promised to another one. ${free}`,
    };
  }
}

export const isOfFork = (origin: StackInstanceOrigin | undefined): boolean =>
  !!origin?.pullRequest?.fork;

function assertLifetime(
  { limits: { maxHours }, of }: Bounds,
  from: Date,
  until: Date,
): void {
  if (until.getTime() <= Date.now()) {
    throw stackConflict(
      STACK_INSTANCE_TOO_LONG_CODE,
      'The end of a temporary instance has to be in the future.',
    );
  }
  if (until.getTime() <= from.getTime() + maxHours * HOUR) return;
  throw stackConflict(
    STACK_INSTANCE_TOO_LONG_CODE,
    `A temporary instance lives at most ${maxHours} hours from when it is made: it is the limit of ${of('maxHours')}. Choose an earlier end.`,
  );
}

/** What is asked for, or what its stack says. Those of forks are cut to a day, whatever the stack says of its own. */
function assertLifetimeOf(
  bounds: Bounds,
  { instanceDefaults }: StackEntity,
  expiresAt: Date | undefined,
  fork = false,
): void {
  if (expiresAt) {
    assertLifetime(bounds, new Date(), expiresAt);
    return;
  }
  if (!fork) assertDefaultHours(bounds, instanceDefaults?.hours);
}

export function assertDefaultHours(
  { limits: { maxHours }, of }: Bounds,
  hours: number | undefined,
): void {
  if (!hours || hours <= maxHours) return;
  throw stackConflict(
    STACK_INSTANCE_TOO_LONG_CODE,
    `The temporary instances of this stack last ${hours} hours when nobody says otherwise, and ${maxHours} is the limit of ${of('maxHours')}. Ask for an earlier end, or change what the stack says.`,
  );
}

export function assertMayOpen({ limits, of }: Bounds): void {
  if (limits.openAddresses) return;
  throw stackConflict(
    STACK_INSTANCE_OPEN_CODE,
    `A temporary instance is not opened without a sign-in here: ${of('openAddresses')} does not allow it. Ask for it with a sign-in, or ask an administrator to allow it.`,
  );
}

const defaultExpiry = (
  { maxHours }: InstanceLimits,
  { instanceDefaults }: StackEntity,
): Date => {
  const usual = instanceDefaults?.hours ?? DEFAULT_INSTANCE_HOURS;
  return new Date(Date.now() + Math.min(usual, maxHours) * HOUR);
};

const diskOnOneServer = () =>
  stackConflict(
    STACK_INSTANCE_DISK_CODE,
    'There is no room on this cluster for this temporary instance as it is, and another server would end the disk limit it must have: each server only counts what is on its own disk. Free some room, or choose another cluster.',
  );

const clusterSilent = () =>
  stackConflict(
    STACK_INSTANCE_CLUSTER_CODE,
    'The cluster does not answer, so Flui cannot tell whether there is room on it. Try again once it does.',
  );

const noRoom = (need: InstanceNeed, why: string) =>
  stackConflict(
    STACK_INSTANCE_NO_ROOM_CODE,
    `There is no room on this cluster for this temporary instance: it needs about ${need.cpuMillicores}m of CPU and up to ${need.peakMemoryMi}Mi of memory. ${why}`,
  );

function assertSize(need: InstanceNeed, limits: InstanceLimits): void {
  const large = tooLarge(need, limits);
  if (!large) return;
  throw stackConflict(
    STACK_INSTANCE_TOO_LARGE_CODE,
    `This temporary instance is too large: ${large}.`,
  );
}

function assertPlace(counts: Counted[]): void {
  const full = counts.find(({ open, most }) => open >= most);
  if (!full) return;
  throw stackConflict(
    STACK_INSTANCE_LIMIT_CODE,
    `${full.of} has ${full.open} temporary instances, and the limit is ${full.most}. Remove one, or ask an administrator to raise the limit.`,
  );
}
