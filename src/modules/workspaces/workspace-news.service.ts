import { Injectable } from '@nestjs/common';
import {
  INBOX_KIND,
  INBOX_STATE,
  InboxNote,
  InboxRing,
} from '../inbox/inbox.core';
import { InboxService } from '../inbox/inbox.service';
import { WorkspaceJobRunEntity } from './entities/workspace-job-run.entity';
import { WorkspaceJobEntity } from './entities/workspace-job.entity';
import { WorkspaceEntity } from './entities/workspace.entity';
import { CHAT_STATE, SeenChat } from './workspace-chat.core';
import {
  AGENTS,
  JOB_REASON,
  JOB_STATUS,
  JobReason,
  JobStatus,
  WORKSPACE_REASON,
  WorkspaceReason,
} from './workspaces.core';

const NOT_STARTED: Partial<Record<WorkspaceReason, string>> = {
  [WORKSPACE_REASON.NO_ROOM]: 'There is not enough free memory for it now.',
  [WORKSPACE_REASON.VOLUME]: 'Its files are on a server that does not answer.',
  [WORKSPACE_REASON.IMAGE]: 'Its environment could not be downloaded.',
  [WORKSPACE_REASON.NOT_ISOLATED]:
    'The servers do not confirm that they keep what runs on them apart.',
};

const WHY: Partial<Record<JobReason, string>> = {
  [JOB_REASON.NO_ROOM]: 'There was not enough free memory to start it.',
  [JOB_REASON.NOT_READY]: 'The Workspace was not ready in time.',
  [JOB_REASON.FLUI_WAS_OFF]: 'Flui was not running when it was due.',
  [JOB_REASON.TIMED_OUT]: 'It took longer than it may, so it was ended.',
  [JOB_REASON.EXIT_CODE]: 'It ended with an error.',
  [JOB_REASON.INTERRUPTED]:
    'It was cut off half way. Check what it did before running it again.',
  [JOB_REASON.STILL_RUNNING]: 'The one before it had not finished.',
};

/** What its owner is told about a Workspace. Never a command or its output. */
@Injectable()
export class WorkspaceNewsService {
  constructor(private readonly inbox: InboxService) {}

  async notStarted(
    workspace: WorkspaceEntity,
    reason: WorkspaceReason,
  ): Promise<void> {
    await this.put(workspace, {
      topicKey: `workspace:${workspace.id}:start`,
      state: INBOX_STATE.ATTENTION,
      tone: 'warning',
      round: workspace.statusSince,
      title: `${workspace.name} did not start`,
      body: NOT_STARTED[reason] ?? 'It took too long. Open it to try again.',
    });
  }

  async wentOff(workspace: WorkspaceEntity): Promise<void> {
    await this.put(workspace, {
      topicKey: `workspace:${workspace.id}:start`,
      state: INBOX_STATE.ATTENTION,
      tone: 'warning',
      round: new Date(),
      rings: 'problem',
      title: `${workspace.name} was turned off`,
      body: 'Its server ran short of memory or disk, or stopped. The files are kept; what was running is not.',
    });
  }

  async notApart(workspace: WorkspaceEntity): Promise<void> {
    await this.put(workspace, {
      topicKey: `workspace:${workspace.id}:start`,
      state: INBOX_STATE.ATTENTION,
      tone: 'warning',
      round: new Date(),
      rings: 'problem',
      title: `${workspace.name} was turned off`,
      body: 'Its servers no longer confirm that they keep what runs on them apart. The files are kept.',
    });
  }

  async wentWithCluster(workspace: WorkspaceEntity): Promise<void> {
    await this.put(
      workspace,
      {
        topicKey: `workspace:${workspace.id}:start`,
        state: INBOX_STATE.DONE,
        tone: 'warning',
        round: workspace.statusSince,
        title: `${workspace.name} was deleted with its cluster`,
        body: 'Its files were on the servers of that cluster.',
      },
      { link: '/workspaces', linkLabel: 'Open Workspaces' },
    );
  }

  async notBackedUp(workspace: WorkspaceEntity): Promise<void> {
    await this.put(workspace, {
      topicKey: `workspace:${workspace.id}:backup`,
      state: INBOX_STATE.ATTENTION,
      tone: 'warning',
      round: new Date(),
      title: `${workspace.name} was not backed up`,
      body: 'Its destination or its server did not answer. Flui tries again in a few hours.',
      quietIfSame: true,
    });
  }

  async backedUp(workspace: WorkspaceEntity): Promise<void> {
    await this.put(workspace, {
      topicKey: `workspace:${workspace.id}:backup`,
      state: INBOX_STATE.DONE,
      tone: 'success',
      round: new Date(),
      title: `${workspace.name} is backed up again`,
      quiet: true,
      onlyIfThere: true,
    });
  }

  /** An agent that asks or has finished while nobody was looking. */
  async chats(workspace: WorkspaceEntity, now: SeenChat[]): Promise<void> {
    const before = workspace.activity?.chats ?? [];
    for (const chat of now) {
      const { label } = AGENTS[chat.agent];
      const asks = chat.state === CHAT_STATE.ASKING;
      if (chat.seen || (!asks && chat.state !== CHAT_STATE.IDLE)) continue;
      if (wasStopped(chat)) continue;
      const ended = chat.failed ? 'did not finish' : 'has finished';
      const was = before.find((b) => b.id === chat.id && b.at === chat.at);
      if (was && !was.seen) continue;
      await this.put(
        workspace,
        {
          topicKey: `workspace-chat:${chat.id}`,
          state: asks ? INBOX_STATE.ATTENTION : INBOX_STATE.DONE,
          tone: asks || chat.failed ? 'warning' : 'success',
          // Left again without an answer, it comes after what was said since.
          round: was ? new Date() : new Date(chat.at),
          rings: ringOfChat(asks, chat.failed),
          title: asks ? `${label} needs an answer` : `${label} ${ended}`,
          body: `In ${workspace.name}.`,
        },
        {
          link: `/workspaces/${workspace.id}/chats/${chat.id}`,
          linkLabel: asks ? 'Answer' : 'Open the conversation',
        },
      );
    }
    const waited = before.filter(
      (b) => b.state === CHAT_STATE.ASKING && !b.seen,
    );
    for (const { id, agent } of waited) {
      const still = now.find((c) => c.id === id);
      if (still && !still.seen && !wasStopped(still)) continue;
      await this.put(workspace, {
        topicKey: `workspace-chat:${id}`,
        state: INBOX_STATE.DONE,
        tone: 'success',
        round: new Date(),
        title: `${AGENTS[agent].label} is not waiting any more`,
        quiet: true,
        onlyIfThere: true,
      });
    }
  }

  /** The same trouble again is the same news. */
  async jobEnded(
    workspace: WorkspaceEntity,
    job: WorkspaceJobEntity,
    run: Pick<WorkspaceJobRunEntity, 'status' | 'reason' | 'dueAt'>,
  ): Promise<void> {
    const told = titleOf(job.name, run.status);
    if (!told) {
      await this.put(workspace, {
        topicKey: `workspace-job:${job.id}`,
        state: INBOX_STATE.DONE,
        tone: 'success',
        round: run.dueAt,
        title: `${job.name} works again`,
        quiet: true,
        onlyIfThere: true,
      });
      return;
    }
    await this.put(workspace, {
      topicKey: `workspace-job:${job.id}`,
      state: INBOX_STATE.ATTENTION,
      tone: run.status === JOB_STATUS.FAILED ? 'error' : 'warning',
      round: run.dueAt,
      title: told,
      body: run.reason ? (WHY[run.reason] ?? null) : null,
      quietIfSame: true,
    });
  }

  private async put(
    workspace: WorkspaceEntity,
    note: Omit<InboxNote, 'recipientUserId' | 'kind' | 'link' | 'linkLabel'>,
    to = {
      link: `/workspaces/${workspace.id}`,
      linkLabel: 'Open the Workspace',
    },
  ): Promise<void> {
    if (!workspace.ownerUserId) return;
    await this.inbox.put({
      ...note,
      recipientUserId: workspace.ownerUserId,
      kind: INBOX_KIND.WORKSPACE,
      ...to,
      clusterId: workspace.clusterId,
    });
  }
}

const wasStopped = ({ state, stopped }: SeenChat): boolean =>
  stopped && state === CHAT_STATE.IDLE;

function ringOfChat(asks: boolean, failed?: boolean): InboxRing {
  if (asks) return 'answer';
  return failed ? 'problem' : 'minor';
}

function titleOf(name: string, status: JobStatus): string | null {
  if (status === JOB_STATUS.MISSED) return `${name} did not run`;
  if (status === JOB_STATUS.FAILED) return `${name} failed`;
  if (status === JOB_STATUS.UNCERTAIN) return `${name} may not have finished`;
  return null;
}
