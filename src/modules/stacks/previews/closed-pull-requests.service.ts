import { Injectable } from '@nestjs/common';
import { PullRequestFacts } from '../../preview-builds/core/preview-build.core';
import {
  PreviewPullRequestsService,
  PreviewedRepository,
} from '../../preview-builds/services/preview-pull-requests.service';
import { InstanceQueue } from '../executor/instance-queue.service';
import { PreviewLeavingService } from '../last-backup/preview-leaving.service';
import { CurrentStackService } from './current-stack.service';
import { Look, isSameTime, settledAt } from './pull-request-look.core';
import { PullRequestRowsService } from './pull-request-rows.service';
import { goesAwayAt, waitOf } from './stack-previews.core';

/** What becomes of the instance of a pull request once that is closed. */
@Injectable()
export class ClosedPullRequestsService {
  constructor(
    private readonly rows: PullRequestRowsService,
    private readonly stacks: CurrentStackService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly leaving: PreviewLeavingService,
    private readonly queue: InstanceQueue,
  ) {}

  async bring(look: Look): Promise<void> {
    const { row, stack, facts, live } = look;
    const { previews: settings } = stack;
    const { headSha } = facts;
    const closedAt = facts.closedAt ?? row.closedAt ?? new Date();
    const due = live && goesAwayAt({ open: false, closedAt }, live, settings);
    let waits = !!live && waitOf(settings) > 0 && due > new Date();
    const goes = !!live && !!settings?.remove && !waits;
    if (goes) {
      const left = await this.letGo(look, due);
      if (left === null) return;
      // One that has to wake for its last backup stays until it did.
      waits = !left;
    }
    const asked = waits && row.wantedAs === 'asked' && row.headSha === headSha;
    if (
      row.open ||
      row.headSha !== headSha ||
      (row.wantedAs && !asked) ||
      (goes && row.settledSha !== headSha) ||
      !isSameTime(row.closedAt, closedAt)
    ) {
      await this.rows.write(row, {
        open: false,
        closedAt,
        headSha,
        // One that is reopened in time goes on from the commit it was left at.
        ...settledAt(waits ? row.settledSha : headSha),
        ...(asked
          ? {
              wantedAs: 'asked' as const,
              askedBy: row.askedBy,
              askedAt: row.askedAt,
            }
          : {}),
      });
    }
  }

  /** Null when it is not to go after all. */
  private async letGo(
    { stack, repository, facts, live }: Look,
    due: Date,
  ): Promise<boolean | null> {
    // As they were read some time ago, and what is removed does not come back.
    if (!(await this.isStillClosed(repository, facts))) return null;
    if (!(await this.stacks.isStillSet(stack))) return null;
    const left = await this.leaving.leave(live, due);
    if (left) await this.queue.now(live.id).catch(() => undefined);
    return left;
  }

  private async isStillClosed(
    { applicationIds: [reader] }: PreviewedRepository,
    { number, closedAt }: PullRequestFacts,
  ): Promise<boolean> {
    const last = await this.pullRequests.find(reader, number);
    return !!last && !last.open && isSameTime(last.closedAt, closedAt);
  }
}
