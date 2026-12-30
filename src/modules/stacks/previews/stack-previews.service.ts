import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { lockRow, unlockRow } from '../../common/leadership/row-lock';
import { PullRequestFacts } from '../../preview-builds/core/preview-build.core';
import { isWorkflowProposal } from '../../preview-builds/core/preview-workflow.core';
import {
  PreviewPullRequestsService,
  PreviewedRepository,
} from '../../preview-builds/services/preview-pull-requests.service';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { isLeftAsleep } from '../last-backup/last-backup.core';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import { ClosedPullRequestsService } from './closed-pull-requests.service';
import { CurrentStackService } from './current-stack.service';
import { OpenPullRequestsService } from './open-pull-requests.service';
import { PreviewCommentsService } from './preview-comments.service';
import { Row, isSameTime } from './pull-request-look.core';
import {
  AskedMeanwhile,
  PullRequestRowsService,
} from './pull-request-rows.service';
import { goesAwayAt, numberIn, previewKey } from './stack-previews.core';

/** Longer than one look may take; whoever died holding it is replaced after that. */
const HOLD_MS = 10 * 60_000;

/**
 * Brings what a stack has for a pull request to what its settings say it should
 * have, given how that pull request is on GitHub. It makes nothing of its own:
 * builds come from the preview builds, and an instance from the service every
 * other temporary instance comes from. Safe to repeat, and to run twice at once.
 */
@Injectable()
export class StackPreviewsService {
  constructor(
    @InjectRepository(StackPullRequestEntity)
    private readonly rows: Repository<StackPullRequestEntity>,
    @InjectRepository(StackInstanceEntity)
    private readonly standing: Repository<StackInstanceEntity>,
    private readonly work: InstanceWorkRepository,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly comments: PreviewCommentsService,
    private readonly current: CurrentStackService,
    private readonly records: PullRequestRowsService,
    private readonly opened: OpenPullRequestsService,
    private readonly closed: ClosedPullRequestsService,
  ) {}

  /** What Flui has something to do with in a repository, besides those open on GitHub. */
  async known(
    stack: StackEntity,
    { githubRepositoryId }: PreviewedRepository,
  ): Promise<{ all: Set<number>; toAsk: Set<number> }> {
    const [rows, instances] = await Promise.all([
      this.rows.find({ where: { stackId: stack.id, githubRepositoryId } }),
      this.standing.find({
        where: { stackId: stack.id, cleaningSince: IsNull() },
        select: { id: true, originKey: true, expiresAt: true, asleep: true },
      }),
    ]);
    const live = instances.flatMap(({ originKey, expiresAt, asleep }) => {
      const number = numberIn(originKey, githubRepositoryId);
      return number === null ? [] : [{ number, expiresAt, asleep }];
    });
    return {
      all: new Set([...rows, ...live].map(({ number }) => number)),
      toAsk: new Set([
        ...rows.filter((r) => r.open).map((r) => r.number),
        ...live
          .filter((instance) => {
            const row = rows.find((r) => r.number === instance.number);
            // A closed one is only asked about when its time is up: once reopened it is among those open.
            if (!row || row.open) return true;
            if (!stack.previews?.remove) return false;
            if (!row.closedAt) return true;
            const due = goesAwayAt(row, instance, stack.previews);
            if (due > new Date()) return false;
            // Its last backup could not be made, and a person has to look.
            return !isLeftAsleep(instance.asleep, due);
          })
          .map((i) => i.number),
      ]),
    };
  }

  /** What is written on a pull request, put right without asking GitHub how that is. */
  async tell(
    id: string,
    repository: PreviewedRepository | null,
  ): Promise<void> {
    const token = await lockRow(this.rows, id, HOLD_MS);
    if (!token) return;
    try {
      const row = await this.rows.findOne({ where: { id } });
      const stack = await this.current.now(row.stackId);
      if (!stack) await this.comments.forget(row);
      else if (!stack.cloning) await this.comments.say(stack, repository, row);
    } finally {
      await unlockRow(this.rows, id, token);
    }
  }

  /** A person asks for the instance of a pull request, or for its last commit in the one there is. */
  async ask(
    stack: StackEntity,
    repository: PreviewedRepository,
    facts: PullRequestFacts,
    askedBy: string,
    vouchedGeneration: number | null = null,
  ): Promise<string> {
    const { id } = await this.records.rowOf(stack, repository, facts, null);
    await this.rows.update({ id }, {
      open: facts.open,
      closedAt: null,
      headSha: facts.headSha,
      wantedAs: 'asked',
      askedBy,
      askedAt: new Date(),
      vouchedGeneration,
      settledSha: null,
      work: null,
      note: null,
      publicNote: null,
      retryAt: null,
    } as Partial<Row>);
    return id;
  }

  /**
   * One look at one pull request. What it was last known to be is asked again
   * before acting on a difference, with nobody else on it: of two looks that
   * read GitHub at different moments, the older one changes nothing.
   */
  async follow(
    { id: stackId, previews }: StackEntity,
    repository: PreviewedRepository,
    seen: PullRequestFacts,
  ): Promise<void> {
    const key = previewKey(repository.githubRepositoryId, seen.number);
    const live = await this.work.byOrigin(stackId, key);
    const starts = seen.open && previews?.create && !isWorkflowProposal(seen);
    if (
      !live &&
      !starts &&
      !(await this.records.rowFor(stackId, repository, seen))
    ) {
      return;
    }
    const known = await this.records.rowOf(
      { id: stackId, previews },
      repository,
      seen,
      live,
    );
    const token = await lockRow(this.rows, known.id, HOLD_MS);
    if (!token) return;
    let row: Row = known;
    try {
      row = (await this.rows.findOne({ where: { id: known.id } })) ?? known;
      const same =
        !known.fresh &&
        row.open === seen.open &&
        row.headSha === seen.headSha &&
        (!seen.closedAt || isSameTime(row.closedAt, seen.closedAt));
      const facts = same
        ? seen
        : await this.pullRequests.find(
            repository.applicationIds[0],
            seen.number,
          );
      const stack = await this.current.now(stackId);
      if (!facts || !stack) return;
      try {
        await this.bring(row, stack, repository, facts);
      } catch (error) {
        if (error instanceof AskedMeanwhile) throw error;
        await this.records.stopped(row, error);
      }
      if (!facts.fork) await this.comments.say(stack, repository, row);
    } catch (error) {
      if (error instanceof AskedMeanwhile) return;
      await this.records.stopped(row, error);
    } finally {
      await unlockRow(this.rows, known.id, token);
    }
  }

  private async bring(
    row: Row,
    stack: StackEntity,
    repository: PreviewedRepository,
    facts: PullRequestFacts,
  ): Promise<void> {
    const live = await this.work.byOrigin(
      stack.id,
      previewKey(row.githubRepositoryId, row.number),
    );
    const look = { row, stack, repository, facts, live };
    await (facts.open ? this.opened.bring(look) : this.closed.bring(look));
  }
}
