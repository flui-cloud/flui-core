import { HttpException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { describeError } from '../../shared/utils/error.util';
import { hasLeft } from '../core/preview-workflow-files.core';
import { PreviewWorkflowEntity } from '../entities/preview-workflow.entity';
import { PreviewWorkflowRemovalService } from './preview-workflow-removal.service';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Long enough to take an application out of a stack and put it back. */
const SETTLES_AFTER = 10 * MINUTE;
const GIVES_UP_AFTER = 14 * DAY;
/** How GitHub refuses a push to a branch with rules. It says the same of a passing trouble. */
const PUSH_REFUSED = new Set([403, 409, 422]);

type Leaving = NonNullable<PreviewWorkflowEntity['leaving']>;

/**
 * Takes the preview files of an application out of its repository once it is
 * deleted or left the stack they were made for: whatever made it leave, nothing
 * can build its previews any more.
 */
@Injectable()
export class DepartedPreviewsService {
  private readonly logger = new Logger(DepartedPreviewsService.name);

  constructor(
    @InjectRepository(PreviewWorkflowEntity)
    private readonly workflows: Repository<PreviewWorkflowEntity>,
    private readonly removal: PreviewWorkflowRemovalService,
  ) {}

  async settle(now = Date.now()): Promise<void> {
    const rows = await this.workflows
      .createQueryBuilder('w')
      .innerJoin('w.application', 'a')
      .addSelect(['a.id', 'a.deletedAt', 'a.stackId'])
      .where('w.leaving IS NOT NULL')
      .orWhere('a.deletedAt IS NOT NULL')
      .orWhere('a.stackId IS DISTINCT FROM w.stackId')
      .getMany();
    for (const row of rows) {
      if (hasLeft(row.application, row)) await this.see(row, now);
      else await this.welcomeBack(row, now);
    }
  }

  private async see(row: PreviewWorkflowEntity, now: number): Promise<void> {
    const { applicationId, repositoryFullName, leaving } = row;
    if (!leaving) {
      await this.note(applicationId, {
        since: new Date(now).toISOString(),
        tries: 0,
        nextAt: new Date(now + SETTLES_AFTER).toISOString(),
      });
      return;
    }
    if (now < Date.parse(leaving.nextAt)) return;
    if (isOver(leaving, now)) {
      if (leaving.proposedAt) await this.lastLook(applicationId);
      const left = await this.removal.letGo(applicationId);
      if (left) {
        this.logger.warn(
          `Preview files may stay in ${left.repository}: ${[left.path, left.forksPath, ...left.secrets].filter(Boolean).join(', ')}`,
        );
      }
      return;
    }
    let learned: Partial<Leaving> = {};
    try {
      learned = await this.takeAway(row, leaving, now);
    } catch (error) {
      this.logger.warn(
        `Preview files not taken out of ${repositoryFullName} yet: ${describeError(error)}`,
      );
    }
    await this.note(applicationId, { ...this.later(leaving, now), ...learned });
  }

  /** It may have been merged since. */
  private async lastLook(applicationId: string): Promise<void> {
    await this.removal
      .takeAwayLeft(applicationId, 'merged')
      .catch(() => undefined);
  }

  private async takeAway(
    { applicationId, delivery }: PreviewWorkflowEntity,
    { proposedAt, refused }: Leaving,
    now: number,
  ): Promise<Partial<Leaving>> {
    if (proposedAt) {
      await this.removal.takeAwayLeft(applicationId, 'merged');
      return {};
    }
    if (delivery !== 'pull-request') {
      try {
        await this.removal.takeAwayLeft(applicationId, 'push');
        return {};
      } catch (error) {
        if (!isRefusedPush(error)) throw error;
        if (!refused) return { refused: true };
      }
    }
    const { pullRequestUrl } = await this.removal.takeAwayLeft(
      applicationId,
      'pull-request',
    );
    return pullRequestUrl ? { proposedAt: new Date(now).toISOString() } : {};
  }

  private async welcomeBack(
    { applicationId, repositoryFullName, leaving }: PreviewWorkflowEntity,
    now: number,
  ): Promise<void> {
    // Tried, it may have opened a pull request even when nobody could write that down.
    if (leaving.tries && !isOver(leaving, now)) {
      if (leaving.back && now < Date.parse(leaving.nextAt)) return;
      try {
        await this.removal.withdrawRemoval(applicationId);
      } catch (error) {
        this.logger.warn(
          `Pull request that removes previews still open in ${repositoryFullName}: ${describeError(error)}`,
        );
        const tries = leaving.back ? leaving.tries : 0;
        await this.note(applicationId, {
          ...this.later({ ...leaving, tries }, now),
          back: true,
        });
        return;
      }
    }
    await this.note(applicationId, null);
  }

  private later(leaving: Leaving, now: number): Leaving {
    const tries = leaving.tries + 1;
    const wait = Math.min(DAY / 4, 5 * MINUTE * 2 ** Math.min(tries, 10));
    return { ...leaving, tries, nextAt: new Date(now + wait).toISOString() };
  }

  /** Changes nothing once the files are gone, and the row with them. */
  private async note(
    applicationId: string,
    leaving: PreviewWorkflowEntity['leaving'],
  ): Promise<void> {
    await this.workflows.update({ applicationId }, { leaving });
  }
}

/** A person has all that time from when they were asked. */
const isOver = ({ since, proposedAt }: Leaving, now: number): boolean =>
  now - Date.parse(proposedAt ?? since) > GIVES_UP_AFTER;

/** GitHub, not Flui: another change of Flui under way in the repository is no answer of its branch. */
const isRefusedPush = (error: unknown): boolean =>
  !(error instanceof HttpException) &&
  PUSH_REFUSED.has((error as { status?: number })?.status);
