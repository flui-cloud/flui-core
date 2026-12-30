import { isDeepStrictEqual } from 'node:util';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, JsonContains, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { PullRequestFacts } from '../../preview-builds/core/preview-build.core';
import { DepartedPreviewsService } from '../../preview-builds/services/departed-previews.service';
import { PreviewBuildsService } from '../../preview-builds/services/preview-builds.service';
import {
  PreviewPullRequestsService,
  PreviewedRepository,
} from '../../preview-builds/services/preview-pull-requests.service';
import { describeError } from '../../shared/utils/error.util';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { isOn } from './stack-previews.core';
import { StackPreviewsService } from './stack-previews.service';

interface Followed {
  stack: StackEntity;
  repository: PreviewedRepository;
}

const TIDY_EVERY_MS = 24 * 60 * 60_000;

/**
 * Looks at the pull requests of the stacks that follow theirs. GitHub is asked
 * how they are now, so an event that never arrived is only a delay. Nothing is
 * asked for a stack with everything off.
 */
@Injectable()
export class PreviewRoundsService {
  private readonly logger = new Logger(PreviewRoundsService.name);
  private going = false;
  private tidiedAt = 0;

  constructor(
    @InjectRepository(StackEntity)
    private readonly stacks: Repository<StackEntity>,
    @InjectRepository(StackPullRequestEntity)
    private readonly rows: Repository<StackPullRequestEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly previews: StackPreviewsService,
    private readonly builds: PreviewBuildsService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly departed: DepartedPreviewsService,
  ) {}

  @Cron(process.env.FLUI_PREVIEWS_CRON || '*/2 * * * *')
  async run(): Promise<void> {
    if (this.going) return;
    this.going = true;
    try {
      await this.part('builds', () => this.checkBuilds());
      await this.part('pull requests', () => this.look());
      await this.part('files left', () => this.departed.settle());
      await this.part('old images', () => this.tidy());
    } finally {
      this.going = false;
    }
  }

  /**
   * An event says only where to look: what it tells may be old by now, or have
   * come twice. Asks nothing about a repository no stack follows.
   */
  async heard(githubRepositoryId: string, number: number): Promise<void> {
    for (const { stack, repository } of await this.followed()) {
      if (repository.githubRepositoryId !== githubRepositoryId) continue;
      await this.part(`pull request #${number}`, async () => {
        const facts = await this.pullRequests.find(
          repository.applicationIds[0],
          number,
        );
        if (facts) await this.previews.follow(stack, repository, facts);
      });
    }
  }

  private async checkBuilds(): Promise<void> {
    for (const id of await this.builds.underway()) {
      await this.part(`build ${id}`, async () => {
        await this.builds.check(id);
      });
    }
  }

  private async look(): Promise<void> {
    const listed = new Map<string, Promise<PullRequestFacts[]>>();
    const followed = await this.followed();
    const trouble = new Map<string, Record<string, string>>();
    for (const { stack, repository } of followed) {
      const { githubRepositoryId, applicationIds, repositoryFullName } =
        repository;
      const [reader] = applicationIds;
      try {
        // Stacks that share a repository share the answer.
        if (!listed.has(githubRepositoryId)) {
          listed.set(githubRepositoryId, this.pullRequests.open(reader));
        }
        // GitHub gives the newest first: the oldest would never get a place.
        const open = [...(await listed.get(githubRepositoryId))].sort(
          (a, b) => a.number - b.number,
        );
        const { all, toAsk } = await this.previews.known(stack, repository);
        for (const facts of open) {
          toAsk.delete(facts.number);
          if (!stack.previews?.create && !all.has(facts.number)) continue;
          await this.previews.follow(stack, repository, facts);
        }
        for (const number of toAsk) {
          const facts = await this.pullRequests.find(reader, number);
          if (facts) await this.previews.follow(stack, repository, facts);
        }
      } catch (error) {
        const why = describeError(error);
        trouble.set(stack.id, {
          ...trouble.get(stack.id),
          [repositoryFullName]: why,
        });
        this.logger.warn(`Pull requests of ${repositoryFullName}: ${why}`);
        const note =
          error instanceof HttpException
            ? why
            : `Its state on GitHub is not known now, so nothing changes. ${why}`;
        const rows = await this.rows.find({
          where: { stackId: stack.id, githubRepositoryId, open: true },
        });
        const waiting = rows.filter((r) => r.settledSha !== r.headSha);
        await this.rows.update({ id: In(waiting.map((r) => r.id)) }, { note });
      }
    }
    await this.keepTrue(followed);
    for (const stack of new Set(followed.map((f) => f.stack))) {
      const now = trouble.get(stack.id) ?? null;
      if (isDeepStrictEqual(now, stack.previewsTrouble ?? null)) continue;
      await this.stacks.update(
        { id: stack.id },
        { previewsTrouble: now as never },
      );
    }
  }

  /** Comments that tell of an instance on what nobody looks at any more: closed, switched off, or taken away. */
  private async keepTrue(followed: Followed[]): Promise<void> {
    const rows = await this.rows.find({
      where: [
        { comment: JsonContains({ there: true }) },
        { comment: JsonContains({ due: true }) },
      ],
    });
    for (const row of rows) {
      const { stack, repository = null } =
        followed.find(
          (f) =>
            f.stack.id === row.stackId &&
            f.repository.githubRepositoryId === row.githubRepositoryId,
        ) ?? {};
      if (row.open && stack?.previews?.comment) continue;
      await this.part(`comment on #${row.number}`, () =>
        this.previews.tell(row.id, repository),
      );
    }
  }

  private async followed(): Promise<Followed[]> {
    const asked = await this.rows.find({
      where: { wantedAs: 'asked', open: true },
    });
    const [set, wanted] = await Promise.all([
      this.stacks.find({
        where: { previews: Not(IsNull()), deletedAt: IsNull() },
      }),
      this.stacks.find({
        where: {
          id: In([...new Set(asked.map((r) => r.stackId))]),
          deletedAt: IsNull(),
        },
      }),
    ]);
    const stacks = new Map(
      [...set.filter((s) => isOn(s.previews)), ...wanted].map((s) => [s.id, s]),
    );
    const found: Followed[] = [];
    for (const stack of stacks.values()) {
      if (stack.cloning) continue;
      const apps = await this.applications.find({
        where: {
          stackId: stack.id,
          stackInstanceId: IsNull(),
          deletedAt: IsNull(),
        },
        select: { id: true },
      });
      const repositories = await this.pullRequests.repositoriesOf(
        apps.map((a) => a.id),
      );
      found.push(...repositories.map((repository) => ({ stack, repository })));
    }
    return found;
  }

  private async tidy(): Promise<void> {
    if (Date.now() - this.tidiedAt < TIDY_EVERY_MS) return;
    this.tidiedAt = Date.now();
    await this.builds.tidy();
  }

  /** One that fails keeps none of the others from being looked at. */
  private async part(what: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.warn(`Previews, ${what}: ${describeError(error)}`);
    }
  }
}
