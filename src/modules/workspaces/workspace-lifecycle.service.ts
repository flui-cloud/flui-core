import {
  BeforeApplicationShutdown,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, Repository } from 'typeorm';
import { withAdvisoryLock } from '../common/leadership/advisory-lock';
import { ClusterStatus } from '../infrastructure/clusters/entities/cluster.entity';
import { WorkspaceJobRunEntity } from './entities/workspace-job-run.entity';
import { WorkspaceUseEntity } from './entities/workspace-use.entity';
import { WorkspaceEntity } from './entities/workspace.entity';
import { WorkspaceKeyService } from './workspace-key.service';
import { WorkspaceNewsService } from './workspace-news.service';
import { WorkspaceOwnerService } from './workspace-owner.service';
import { WorkspaceRuntimeService } from './workspace-runtime.service';
import { WorkspaceStorageService } from './workspace-storage.service';
import { WORKSPACE_SIZES } from './workspace-manifests';
import {
  JOB_OPEN,
  JOB_STATUS,
  START_LIMIT_MS,
  UseKind,
  WORKSPACE_CODE,
  WORKSPACE_REASON,
  WORKSPACE_STATUS,
  WorkspaceReason,
  WorkspaceStatus,
} from './workspaces.core';

const PASSING: WorkspaceStatus[] = [
  WORKSPACE_STATUS.STARTING,
  WORKSPACE_STATUS.STOPPING,
  WORKSPACE_STATUS.DELETING,
];

export interface Use {
  kind: UseKind;
  ref: string;
  seconds: number;
}

export function refused(code: string, message: string, extra: object = {}) {
  return new ConflictException({ statusCode: 409, code, message, ...extra });
}

/**
 * Turns Workspaces on and off. What is wanted is written on the row first, with
 * the row held, so two people, two copies of Flui and a job arriving together
 * agree on one start. Then one copy at a time brings the cluster to it.
 */
@Injectable()
export class WorkspaceLifecycleService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(WorkspaceLifecycleService.name);
  private readonly driving = new Set<string>();
  private closing = false;
  /** Between two looks at a Workspace that is on its way. */
  stepMs = 1_500;

  constructor(
    @InjectRepository(WorkspaceEntity)
    private readonly workspaces: Repository<WorkspaceEntity>,
    @InjectRepository(WorkspaceUseEntity)
    private readonly uses: Repository<WorkspaceUseEntity>,
    @InjectRepository(WorkspaceJobRunEntity)
    private readonly runs: Repository<WorkspaceJobRunEntity>,
    private readonly db: DataSource,
    private readonly runtime: WorkspaceRuntimeService,
    private readonly keys: WorkspaceKeyService,
    private readonly owners: WorkspaceOwnerService,
    private readonly news: WorkspaceNewsService,
    private readonly storage: WorkspaceStorageService,
  ) {}

  beforeApplicationShutdown(): void {
    this.closing = true;
  }

  /**
   * Keeps the Workspace on for one use, starting it when it is off. The use and
   * the start are written together: a stop decided meanwhile sees them both.
   */
  async takeUp(id: string, use?: Use, wake = true): Promise<WorkspaceEntity> {
    const seen = await this.workspaces.findOneByOrFail({ id });
    const checked = this.isOff(seen.status);
    if (checked && !wake) return seen;
    if (checked) await this.assertCanStart(seen);
    const { workspace, started, again } = await this.held(
      id,
      async (row, m) => {
        if (row.status === WORKSPACE_STATUS.DELETING) {
          throw refused(
            WORKSPACE_CODE.GOING,
            `${row.name} is being deleted, so it cannot be opened.`,
          );
        }
        if (row.blockedAt) {
          throw refused(
            WORKSPACE_CODE.BLOCKED,
            `${row.name} was stopped by whoever runs this installation. Ask them to allow it again.`,
          );
        }
        const starts = this.isOff(row.status);
        if (starts && !wake) {
          return { workspace: row, started: false, again: false };
        }
        // It went off since it was looked at: whether it may start was not asked.
        if (starts && !checked) {
          return { workspace: row, started: false, again: true };
        }
        if (use) await this.writeUse(m, id, use);
        row.lastUsedAt = new Date();
        if (starts) {
          row.status = WORKSPACE_STATUS.STARTING;
          row.reason = null;
          row.statusSince = new Date();
          row.generation += 1;
          row.activity = null;
        }
        return { workspace: await m.save(row), started: starts, again: false };
      },
    );
    if (again) return this.takeUp(id, use);
    if (started) this.drive(id);
    return workspace;
  }

  async renew(id: string, use: Use): Promise<void> {
    await this.uses.update(
      { workspaceId: id, kind: use.kind, ref: use.ref },
      { until: new Date(Date.now() + use.seconds * 1_000) },
    );
  }

  /** Lets go of one's own use only. The time without use starts counting here. */
  async release(id: string, kind: UseKind, ref: string): Promise<void> {
    await this.uses.delete({ workspaceId: id, kind, ref });
    await this.workspaces.update({ id }, { lastUsedAt: new Date() });
  }

  /** What still needs it on: uses that hold, and jobs waiting or running. */
  async countUses(id: string, m: EntityManager = this.db.manager) {
    const [uses, jobs] = await Promise.all([
      m
        .createQueryBuilder(WorkspaceUseEntity, 'u')
        .where('u."workspaceId" = :id AND u."until" > now()', { id })
        .getMany(),
      m.countBy(WorkspaceJobRunEntity, {
        workspaceId: id,
        status: In([...JOB_OPEN]),
      }),
    ]);
    return { uses, jobs, total: uses.length + jobs };
  }

  /** The nearest appointment already booked and not begun. */
  async waitingFor(id: string): Promise<Date | null> {
    const run = await this.runs.findOne({
      where: { workspaceId: id, status: JOB_STATUS.WAITING },
      order: { dueAt: 'ASC' },
    });
    return run?.dueAt ?? null;
  }

  /**
   * Stops it because nobody uses it, unless somebody has started to since that
   * was decided.
   */
  async stopIdle(decidedOn: WorkspaceEntity): Promise<boolean> {
    const stopped = await this.held(decidedOn.id, async (row, m) => {
      const same =
        row.status === WORKSPACE_STATUS.RUNNING &&
        row.generation === decidedOn.generation &&
        row.lastUsedAt.getTime() === decidedOn.lastUsedAt.getTime() &&
        !row.keepOn;
      if (!same || (await this.countUses(row.id, m)).total > 0) return false;
      await this.turnOff(m, row, WORKSPACE_REASON.IDLE);
      return true;
    });
    if (stopped) this.drive(decidedOn.id);
    return stopped;
  }

  async stop(id: string, reason: WorkspaceReason | null = null): Promise<void> {
    await this.held(id, async (row, m) => {
      if (
        row.status === WORKSPACE_STATUS.DELETING ||
        row.status === WORKSPACE_STATUS.STOPPED
      ) {
        if (row.reason !== reason && row.status === WORKSPACE_STATUS.STOPPED) {
          row.reason = reason;
          await m.save(row);
        }
        return;
      }
      await m.delete(WorkspaceUseEntity, { workspaceId: id });
      await this.turnOff(m, row, reason);
    });
    this.drive(id);
  }

  async remove(id: string): Promise<void> {
    await this.held(id, async (row, m) => {
      await m.delete(WorkspaceUseEntity, { workspaceId: id });
      row.status = WORKSPACE_STATUS.DELETING;
      row.statusSince = new Date();
      row.generation += 1;
      await m.save(row);
    });
    this.drive(id);
  }

  /** Whether it may be started now, and if not, why, in words for its owner. */
  async assertCanStart(workspace: WorkspaceEntity): Promise<void> {
    const apart = await this.runtime.isolationAnswer(workspace.clusterId);
    if (apart !== 'on') {
      throw refused(
        WORKSPACE_CODE.NOT_ISOLATED,
        apart === 'unknown'
          ? 'The servers of this cluster have not said yet whether they keep what runs on them apart. On a new cluster this takes a few minutes. If it goes on, whoever runs the installation can check that every server is reporting.'
          : 'The servers of this cluster do not confirm that they keep what runs on them apart, so a Workspace cannot run here. Whoever runs the installation can turn that on in the maintenance settings of the cluster.',
      );
    }
    const room = await this.runtime.roomFor(
      workspace.clusterId,
      workspace.size,
      workspace.namespace,
    );
    if (room.fits === false) {
      const { label, memoryMi } = WORKSPACE_SIZES[workspace.size];
      throw refused(
        WORKSPACE_CODE.NO_ROOM,
        room.reason === 'too_big'
          ? `${workspace.name} (${label}) can use up to ${memoryMi / 1024} GB of memory, more than the server can give it. Choose a smaller size, or a cluster with bigger servers.`
          : `There is not enough free memory for ${workspace.name} (${label}) without slowing down the applications that are running. Stop something, choose a smaller size, or add a server.`,
      );
    }
  }

  /** Carries on what another copy of the API left half way. */
  @Cron(CronExpression.EVERY_10_SECONDS)
  async sweep(): Promise<void> {
    const passing = await this.workspaces.find({
      where: [
        { status: In(PASSING) },
        { ownerUserId: IsNull() },
        { cluster: { status: ClusterStatus.DELETED } },
      ],
      relations: { cluster: true },
      select: {
        id: true,
        status: true,
        ownerUserId: true,
        cluster: { id: true, status: true },
      },
    });
    for (const { id, status, ownerUserId, cluster } of passing) {
      const lost = !ownerUserId || cluster?.status === ClusterStatus.DELETED;
      if (lost && status !== WORKSPACE_STATUS.DELETING) {
        await this.remove(id);
      } else if (PASSING.includes(status)) this.drive(id);
    }
  }

  drive(id: string): void {
    if (this.driving.has(id) || this.closing) return;
    this.driving.add(id);
    void this.bring(id)
      .catch((error) =>
        this.logger.warn(
          `Workspace ${id} could not be brought where it should be: ${String(error)}`,
        ),
      )
      .finally(() => this.driving.delete(id));
  }

  /** Resolves when nothing started by this copy is still under way. */
  async idle(): Promise<void> {
    while (this.driving.size) await pause(50);
  }

  /**
   * One step at a time, each with the lock taken for that step alone: held for
   * a whole start it would keep a connection to the database for minutes.
   */
  private async bring(id: string): Promise<void> {
    const made = { generation: -1 };
    while (!this.closing) {
      const turn = await withAdvisoryLock(this.db, `workspace:${id}`, () =>
        this.step(id, made),
      );
      if (!turn.ran || !turn.result) return;
      await pause(this.stepMs);
    }
  }

  /** False when there is nothing left to bring anywhere. */
  private async step(
    id: string,
    made: { generation: number },
  ): Promise<boolean> {
    const row = await this.workspaces.findOneBy({ id });
    if (!row || !PASSING.includes(row.status)) return false;
    if (row.status === WORKSPACE_STATUS.DELETING)
      return !(await this.gone(row));
    if (row.status === WORKSPACE_STATUS.STOPPING) {
      await this.keys.takeBack(row);
      await this.runtime.setMachine(row, false);
      const machine = await this.runtime.machine(row);
      if (machine.state === 'none') {
        await this.settle(row, WORKSPACE_STATUS.STOPPED, row.reason);
      }
      return true;
    }
    const late = Date.now() - row.statusSince.getTime() > START_LIMIT_MS;
    const machine = await this.runtime.machine(row).catch((error) => {
      if (!late) throw error;
      return { state: 'unreachable' as const };
    });
    if (machine.state === 'ready' && machine.generation === row.generation) {
      await this.ready(row);
    } else if (late) {
      await this.failed(row, machine);
    } else if (
      machine.state !== 'leaving' &&
      made.generation !== row.generation
    ) {
      await this.runtime.prepare(row);
      if (await this.putOn(row, machine.state === 'none')) {
        made.generation = row.generation;
      }
    }
    return true;
  }

  /**
   * One Workspace of a cluster at a time: two that start together would both be
   * given the same free memory. False when it is another one's turn.
   */
  private async putOn(row: WorkspaceEntity, fresh: boolean): Promise<boolean> {
    const turn = await withAdvisoryLock(
      this.db,
      `workspaces:room:${row.clusterId}`,
      async () => {
        const room = fresh
          ? await this.runtime.roomFor(row.clusterId, row.size, row.namespace)
          : null;
        if (room?.fits === false) {
          await this.failed(row, {
            state: 'none',
            problem: WORKSPACE_REASON.NO_ROOM,
          });
          return;
        }
        await this.runtime.setMachine(
          row,
          true,
          room?.fits ? room.servers : undefined,
        );
      },
    );
    return turn.ran;
  }

  private async ready(row: WorkspaceEntity): Promise<void> {
    const owner = await this.owners.current(row);
    if (!owner) {
      await this.stop(row.id, WORKSPACE_REASON.ACCESS_LOST);
      return;
    }
    await this.keys
      .handOver(row, owner)
      .catch((error) =>
        this.logger.warn(
          `Workspace ${row.id} starts without its key: ${String(error)}`,
        ),
      );
    const startSeconds = Math.round(
      (Date.now() - row.statusSince.getTime()) / 1_000,
    );
    await this.settle(row, WORKSPACE_STATUS.RUNNING, null, {
      startSeconds,
      lastUsedAt: new Date(),
    });
    void this.storage.hold(row);
  }

  private async failed(
    row: WorkspaceEntity,
    machine: { state: string; problem?: WorkspaceReason | null },
  ): Promise<void> {
    const reason = machine.problem ?? WORKSPACE_REASON.SLOW_START;
    await this.keys.takeBack(row);
    await this.runtime.setMachine(row, false).catch(() => undefined);
    const moved = await this.settle(row, WORKSPACE_STATUS.FAILED, reason);
    if (moved) await this.news.notStarted(row, reason);
  }

  private async gone(row: WorkspaceEntity): Promise<boolean> {
    await this.keys.takeBack(row);
    // With its cluster went the servers it was on: there is nobody left to ask.
    const nowhere = await this.runtime.clusterDeleted(row.clusterId);
    if (!nowhere && !(await this.runtime.removeAll(row))) return false;
    await this.keys.revoke(row);
    if (nowhere) await this.news.wentWithCluster(row);
    await this.workspaces.delete({ id: row.id });
    return true;
  }

  /** Only if it is still the same start or stop that is being carried out. */
  private async settle(
    row: WorkspaceEntity,
    status: WorkspaceStatus,
    reason: WorkspaceReason | null,
    also: Partial<WorkspaceEntity> = {},
  ): Promise<boolean> {
    const { affected } = await this.workspaces.update(
      { id: row.id, status: row.status, generation: row.generation },
      { status, reason, statusSince: new Date(), ...(also as object) },
    );
    return !!affected;
  }

  private async turnOff(
    m: EntityManager,
    row: WorkspaceEntity,
    reason: WorkspaceReason | null,
  ): Promise<void> {
    row.status = WORKSPACE_STATUS.STOPPING;
    row.reason = reason;
    row.statusSince = new Date();
    row.activity = null;
    await m.save(row);
  }

  private held<T>(
    id: string,
    work: (row: WorkspaceEntity, m: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (m) => {
      const row = await m.findOneOrFail(WorkspaceEntity, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      return work(row, m);
    });
  }

  private async writeUse(m: EntityManager, id: string, use: Use) {
    await m.query(
      `INSERT INTO "workspace_uses" ("workspaceId", "kind", "ref", "until")
       VALUES ($1, $2, $3, now() + make_interval(secs => $4))
       ON CONFLICT ("workspaceId", "kind", "ref") DO UPDATE SET "until" = EXCLUDED."until"`,
      [id, use.kind, use.ref, use.seconds],
    );
  }

  private isOff(status: WorkspaceStatus): boolean {
    return (
      status === WORKSPACE_STATUS.STOPPED ||
      status === WORKSPACE_STATUS.STOPPING ||
      status === WORKSPACE_STATUS.FAILED
    );
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
