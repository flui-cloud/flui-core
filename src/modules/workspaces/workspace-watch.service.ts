import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { WorkspaceJobEntity } from './entities/workspace-job.entity';
import { WorkspaceEntity } from './entities/workspace.entity';
import { CHAT_PROGRAM, CHAT_STATE, SeenChat } from './workspace-chat.core';
import { WorkspaceChatService } from './workspace-chat.service';
import { WorkspaceLifecycleService } from './workspace-lifecycle.service';
import { WorkspaceOwnerService } from './workspace-owner.service';
import { WorkspaceNewsService } from './workspace-news.service';
import { Machine, WorkspaceRuntimeService } from './workspace-runtime.service';
import {
  USE_KIND,
  WORKSPACE_REASON,
  WORKSPACE_STATUS,
  idleAnswer,
  prepareMs,
} from './workspaces.core';

const MISSING_LIMIT_MS = 3 * 60_000;
/** Reports can fail to arrive for a while without anything having changed. */
const UNSURE_LIMIT_MS = 10 * 60_000;

/** Looks at the Workspaces that are on: what they do, and whether they still may. */
@Injectable()
export class WorkspaceWatchService {
  private readonly logger = new Logger(WorkspaceWatchService.name);
  private readonly missingSince = new Map<string, number>();
  private readonly unsureSince = new Map<string, number>();
  private fencedAt = '';

  constructor(
    @InjectRepository(WorkspaceEntity)
    private readonly workspaces: Repository<WorkspaceEntity>,
    @InjectRepository(WorkspaceJobEntity)
    private readonly jobs: Repository<WorkspaceJobEntity>,
    private readonly lifecycle: WorkspaceLifecycleService,
    private readonly runtime: WorkspaceRuntimeService,
    private readonly owners: WorkspaceOwnerService,
    private readonly news: WorkspaceNewsService,
    private readonly chats: WorkspaceChatService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async look(now = new Date()): Promise<void> {
    const all = await this.workspaces.findBy({
      status: WORKSPACE_STATUS.RUNNING,
    });
    const on = await this.stillApart(all, now);
    await Promise.all(
      on.map((workspace) =>
        this.lookAt(workspace, now).catch((error) =>
          this.logger.warn(
            `Workspace ${workspace.id} could not be looked at: ${String(error)}`,
          ),
        ),
      ),
    );
  }

  /** Stops those on servers that no longer say they keep things apart. */
  private async stillApart(
    on: WorkspaceEntity[],
    now: Date,
  ): Promise<WorkspaceEntity[]> {
    const lost = new Set<string>();
    for (const clusterId of new Set(on.map((w) => w.clusterId))) {
      if (await this.runtime.isolated(clusterId).catch(() => false)) {
        this.unsureSince.delete(clusterId);
        continue;
      }
      const since = this.unsureSince.get(clusterId) ?? now.getTime();
      this.unsureSince.set(clusterId, since);
      if (now.getTime() - since >= UNSURE_LIMIT_MS) lost.add(clusterId);
    }
    for (const workspace of on.filter((w) => lost.has(w.clusterId))) {
      await this.lifecycle.stop(workspace.id, WORKSPACE_REASON.NOT_ISOLATED);
      await this.news.notApart(workspace);
    }
    return on.filter((w) => !lost.has(w.clusterId));
  }

  /** A server that has just joined is named in the rules within a minute. */
  @Cron(CronExpression.EVERY_MINUTE)
  async followServers(): Promise<void> {
    const servers = (await this.runtime.everyServer()).join(' ');
    if (servers === this.fencedAt) return;
    await this.keepFences();
    this.fencedAt = servers;
  }

  /** Servers come and go, and the rule about what a Workspace may reach names them. */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async keepFences(): Promise<void> {
    const on = await this.workspaces.findBy({
      status: WORKSPACE_STATUS.RUNNING,
    });
    for (const workspace of on) {
      await this.runtime
        .fence(workspace)
        .catch((error) =>
          this.logger.warn(
            `The network rule of Workspace ${workspace.id} was not renewed: ${String(error)}`,
          ),
        );
    }
  }

  private async lookAt(workspace: WorkspaceEntity, now: Date): Promise<void> {
    const machine = await this.runtime.machine(workspace);
    if (!(await this.owners.current(workspace))) {
      await this.lifecycle.stop(workspace.id, WORKSPACE_REASON.ACCESS_LOST);
      return;
    }
    if (machine.state !== 'ready') {
      await this.missing(workspace, machine, now);
      return;
    }
    this.missingSince.delete(workspace.id);
    const { uses } = await this.lifecycle.countUses(workspace.id);
    const activity = await this.runtime.activity(
      workspace,
      uses.filter((u) => u.kind === USE_KIND.TERMINAL).map((u) => u.ref),
    );
    if (activity) {
      activity.machine = `${machine.pod}:${machine.restarts}`;
      const before = workspace.activity?.machine;
      if (activity.busy.includes(CHAT_PROGRAM)) {
        activity.chats = await this.seenChats(workspace);
      }
      await this.news
        .chats(workspace, activity.chats ?? [])
        .catch((error) =>
          this.logger.warn(
            `Workspace ${workspace.id}: its owner was not told about a conversation: ${String(error)}`,
          ),
        );
      await this.workspaces.update(
        { id: workspace.id, generation: workspace.generation },
        {
          activity: activity as object,
          ...(before && before !== activity.machine
            ? { reason: WORKSPACE_REASON.RESTARTED }
            : {}),
        },
      );
    }
    const [{ total }, next] = await Promise.all([
      this.lifecycle.countUses(workspace.id),
      this.nextJobAt(workspace),
    ]);
    const answer = idleAnswer(
      {
        status: workspace.status,
        keepOn: workspace.keepOn,
        idleMinutes: workspace.idleMinutes,
        lastUsedAt: workspace.lastUsedAt,
        uses: total,
        busy: activity?.busy ?? null,
        nextJobAt: next,
        prepareMs: prepareMs(workspace.startSeconds),
      },
      now,
    );
    if (answer === 'used') {
      await this.workspaces.update({ id: workspace.id }, { lastUsedAt: now });
    } else if (answer === 'stop') {
      await this.lifecycle.stopIdle(workspace);
    }
  }

  /** Without their titles, which are the words of their owner. */
  private async seenChats(workspace: WorkspaceEntity): Promise<SeenChat[]> {
    try {
      const chats = await this.chats.look(workspace);
      return chats
        .filter((c) => c.state !== CHAT_STATE.OFF)
        .map(({ id, agent, state, seen, failed, stopped, at }) => ({
          id,
          agent,
          state,
          seen,
          failed,
          stopped,
          at,
        }));
    } catch {
      return workspace.activity?.chats ?? [];
    }
  }

  /** Evicted, or its server went away: it comes back by itself, or it is off. */
  private async missing(
    workspace: WorkspaceEntity,
    machine: Machine,
    now: Date,
  ): Promise<void> {
    const since = this.missingSince.get(workspace.id) ?? now.getTime();
    this.missingSince.set(workspace.id, since);
    if (now.getTime() - since < MISSING_LIMIT_MS) return;
    this.missingSince.delete(workspace.id);
    const problem = machine.state === 'coming' ? machine.problem : null;
    const reason = problem ?? WORKSPACE_REASON.RESTARTED;
    await this.lifecycle.stop(workspace.id, reason);
    await this.news.wentOff(workspace);
  }

  private async nextJobAt(workspace: WorkspaceEntity): Promise<Date | null> {
    if (workspace.jobsPausedAt) return null;
    const next = await this.jobs.findOne({
      where: {
        workspaceId: workspace.id,
        enabled: true,
        nextAt: Not(IsNull()),
      },
      order: { nextAt: 'ASC' },
    });
    return next?.nextAt ?? null;
  }
}
