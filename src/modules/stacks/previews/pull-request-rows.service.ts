import {
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { GithubUnansweredError } from '../../applications/utils/reported-runs';
import { PullRequestFacts } from '../../preview-builds/core/preview-build.core';
import { PREVIEW_FORK_WAITING_CODE } from '../../preview-builds/preview-errors';
import { PreviewedRepository } from '../../preview-builds/services/preview-pull-requests.service';
import { describeError } from '../../shared/utils/error.util';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import {
  ASKS_GITHUB,
  IN_FLUI,
  LOOKS_FOR_MS,
  LOOK_AGAIN_MS,
  PASSES,
  publicly,
} from './preview-stops.core';
import { Row, settledAt } from './pull-request-look.core';
import { commitOf, lookAgainIn } from './stack-previews.core';

/** Somebody asked for it again since: what was being done is not for that. */
export class AskedMeanwhile extends Error {}

/** What Flui has on record of each pull request: where it is, and what stands in its way. */
@Injectable()
export class PullRequestRowsService {
  private readonly logger = new Logger(PullRequestRowsService.name);

  constructor(
    @InjectRepository(StackPullRequestEntity)
    private readonly rows: Repository<StackPullRequestEntity>,
  ) {}

  /** What an error means for the pull request: nothing at all when GitHub did not answer. */
  async stopped(row: Row, error: unknown): Promise<void> {
    if (error instanceof GithubUnansweredError) {
      await this.write(row, { note: error.message });
      return;
    }
    if (!(error instanceof HttpException)) {
      this.logger.warn(
        `Pull request #${row.number} of ${row.repositoryFullName}: ${describeError(error)}`,
      );
      await this.wait(
        row,
        'Something went wrong in Flui. It tries again soon.',
        IN_FLUI,
      );
      return;
    }
    const { code } = error.getResponse() as { code?: string };
    if (ASKS_GITHUB[code] && row.work) {
      await this.waitForGithub(row, error.message, code);
    } else if (error instanceof ForbiddenException || PASSES.has(code)) {
      await this.wait(row, error.message, publicly(code));
    } else {
      await this.settle(row, error.message, publicly(code));
    }
  }

  wait(row: Row, note: string, publicNote: string): Promise<void> {
    return this.write(row, {
      note,
      publicNote,
      retryAt: new Date(Date.now() + LOOK_AGAIN_MS),
    });
  }

  /** Less and less often, since each look counts against what GitHub lets Flui ask for everything else. */
  private async waitForGithub(
    row: Row,
    note: string,
    code: string,
  ): Promise<void> {
    const { waitsSince = new Date().toISOString() } = row.work;
    const waited = Date.now() - new Date(waitsSince).getTime();
    if (code === PREVIEW_FORK_WAITING_CODE && waited >= LOOKS_FOR_MS) {
      await this.settle(
        row,
        `${note} Flui looked for a day and stopped. It starts again with a new commit, or when somebody asks for this pull request.`,
        publicly(code),
      );
      return;
    }
    const after = Math.min(lookAgainIn(waited), ASKS_GITHUB[code]);
    await this.write(row, {
      note,
      publicNote: publicly(code),
      retryAt: new Date(Date.now() + after),
      work: { ...row.work, waitsSince },
    });
  }

  /** Without a `publicNote` nothing of it is worth telling whoever reads the pull request. */
  settle(
    row: Row,
    note: string,
    publicNote: string | null = null,
  ): Promise<void> {
    return this.write(row, { ...settledAt(row.headSha), note, publicNote });
  }

  /** What stood in the way is over, unless it is said again. */
  async write(row: Row, facts: Partial<Row>): Promise<void> {
    const set = { note: null, publicNote: null, retryAt: null, ...facts };
    const { affected } = await this.rows.update(
      { id: row.id, askedAt: row.askedAt ?? IsNull() },
      set as never,
    );
    if (!affected) throw new AskedMeanwhile();
    Object.assign(row, set);
  }

  rowFor(
    stackId: string,
    { githubRepositoryId }: PreviewedRepository,
    { number }: Pick<PullRequestFacts, 'number'>,
  ): Promise<Row | null> {
    return this.rows.findOne({
      where: { stackId, githubRepositoryId, number },
    });
  }

  async rowOf(
    stack: Pick<StackEntity, 'id' | 'previews'>,
    repository: PreviewedRepository,
    facts: PullRequestFacts,
    live: StackInstanceEntity | null,
  ): Promise<Row & { fresh?: true }> {
    const known = await this.rowFor(stack.id, repository, facts);
    if (known) return known;
    const { since } = stack.previews ?? {};
    const before = !since || facts.openedAt < new Date(since);
    const settledBefore = before ? facts.headSha : null;
    const settledSha = live ? commitOf(live, facts.number) : settledBefore;
    await this.rows
      .createQueryBuilder()
      .insert()
      .values({
        stackId: stack.id,
        githubRepositoryId: repository.githubRepositoryId,
        repositoryFullName: repository.repositoryFullName,
        number: facts.number,
        fork: facts.fork,
        open: facts.open,
        closedAt: facts.closedAt ?? null,
        headSha: facts.headSha,
        settledSha,
        instanceId: live?.id ?? null,
      })
      .orIgnore()
      .execute();
    return Object.assign(await this.rowFor(stack.id, repository, facts), {
      fresh: true as const,
    });
  }
}
