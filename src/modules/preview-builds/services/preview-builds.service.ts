import {
  HttpException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { pinnedTo } from '../../applications/utils/image-digest.util';
import { describeError } from '../../shared/utils/error.util';
import {
  PreviewBuildStatus as S,
  PreviewRun,
  UNDERWAY,
  fileFor,
  isRunOf,
  isStillHead,
} from '../core/preview-build.core';
import {
  PreviewBuild,
  PreviewBuildRequest,
  PreviewBuildTarget,
  forkOf,
  kindOf,
  viewOf,
} from '../core/preview-build-view.core';
import {
  PreviewReport,
  isPreviewReportToken,
} from '../core/preview-workflow.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';
import {
  PREVIEW_REPOSITORY_CHANGED_CODE,
  forkRefused,
} from '../preview-errors';
import { ForkBuildsService } from './fork-builds.service';
import { PreviewBuildProgressService } from './preview-build-progress.service';
import { PreviewBuildRowsService } from './preview-build-rows.service';
import { PreviewBuildTargetsService } from './preview-build-targets.service';
import { PreviewGithubService } from './preview-github.service';
import { PreviewImagesService } from './preview-images.service';
import {
  PreviewSubject,
  PreviewWorkflowsService,
} from './preview-workflows.service';

export type {
  PreviewBuild,
  PreviewBuildRequest,
} from '../core/preview-build-view.core';

/**
 * Images for temporary instances, by commit. Nothing here releases anything:
 * the caller is handed an image by its digest and decides what to do with it.
 * Who may ask is checked by the caller.
 */
@Injectable()
export class PreviewBuildsService {
  private readonly logger = new Logger(PreviewBuildsService.name);

  constructor(
    @InjectRepository(PreviewBuildEntity)
    private readonly builds: Repository<PreviewBuildEntity>,
    @InjectRepository(AppBuildEntity)
    private readonly releases: Repository<AppBuildEntity>,
    private readonly workflows: PreviewWorkflowsService,
    private readonly github: PreviewGithubService,
    private readonly images: PreviewImagesService,
    private readonly forks: ForkBuildsService,
    private readonly rows: PreviewBuildRowsService,
    private readonly targets: PreviewBuildTargetsService,
    private readonly progress: PreviewBuildProgressService,
  ) {}

  /**
   * The build of what is asked for: the one there is, or a new one. Asked
   * twice, even at once, it is the same build.
   */
  async request(asked: PreviewBuildRequest): Promise<PreviewBuild> {
    const subject = await this.workflows.subject(asked.applicationId);
    const target = await this.targets.targetOf(subject, asked);
    if (target.fork) {
      if (!asked.mayBeFork) throw forkRefused(target.pullRequest);
      await this.forks.assertAllowed(subject, target.pullRequest);
    }
    const known =
      (await this.standing(subject, target)) ??
      (await this.releaseOf(subject, target));
    if (known) return known;

    // Nothing is recorded for a fork before GitHub has built it.
    const artifact = target.fork
      ? await this.forks.artifactFor(subject, forkOf(target))
      : undefined;
    if (target.fork) {
      await this.forks.assertRoom(subject.app.id, target.pullRequest);
    }
    const run = await this.startedByGithub(subject, target);
    const build = await this.rows.record(subject.app.id, target, run);
    if (!run) await this.progress.start(subject, build, true, artifact);
    return viewOf(await this.rows.byId(build.id));
  }

  /** The same, only when it is there already: nothing is built for it. */
  async built(asked: PreviewBuildRequest): Promise<PreviewBuild | null> {
    const subject = await this.workflows.subject(asked.applicationId);
    const target = await this.targets.targetOf(subject, asked);
    if (target.fork) throw forkRefused(target.pullRequest);
    const known = await this.standing(subject, target);
    return known?.status === S.READY ? known : this.releaseOf(subject, target);
  }

  get(id: string): Promise<PreviewBuild> {
    return this.rows.get(id);
  }

  /** Those nobody knows the end of yet, for whoever calls `check` from time to time. */
  async underway(): Promise<string[]> {
    const found = await this.builds.find({
      where: { status: In(UNDERWAY) },
      select: { id: true },
      order: { updatedAt: 'ASC' },
      take: 100,
    });
    return found.map((b) => b.id);
  }

  /**
   * Asks GitHub how a build is going and records it. Safe to repeat. Throws
   * `GithubUnansweredError` when GitHub does not answer: nothing changed then.
   */
  async check(id: string): Promise<PreviewBuild> {
    return this.progress.settle(await this.rows.byId(id));
  }

  /**
   * Whether a build still stands for a pull request: only while its commit is
   * the last one there. To be asked again right before it is used. False too
   * when the repository is no longer the one previews were set up in.
   */
  async stands(
    build: Pick<PreviewBuild, 'applicationId' | 'commitSha' | 'fork'>,
    pullRequest: number,
  ): Promise<boolean> {
    const { repository } = await this.workflows.subject(build.applicationId);
    try {
      const facts = await this.github.pullRequest(repository, pullRequest);
      return !!facts && isStillHead(build, facts);
    } catch (error) {
      if (codeOf(error) === PREVIEW_REPOSITORY_CHANGED_CODE) return false;
      throw error;
    }
  }

  /**
   * Lets go of the old previews of every application that has some on GitHub,
   * also of those whose previews were removed. For whoever comes by from time
   * to time: once a day is enough.
   */
  async tidy(): Promise<number> {
    const ofForks = await this.forks.tidy().catch((error) => {
      this.logger.warn(
        `Old images of forks stay on the registry: ${describeError(error)}`,
      );
      return 0;
    });
    const rows = await this.builds
      .createQueryBuilder('b')
      .innerJoin('b.application', 'a', 'a.deletedAt IS NULL')
      .select('DISTINCT b.applicationId', 'id')
      .where('b.status = :ready', { ready: S.READY })
      .getRawMany<{ id: string }>();
    let removed = ofForks;
    for (const { id } of rows) {
      const userId = await this.workflows.accountOf(id);
      if (userId) removed += await this.images.cleanUp(id, userId);
    }
    return removed;
  }

  /**
   * What a build says when it ends. It only makes Flui look sooner: GitHub is
   * asked about the run, and the registry about the image.
   */
  async report(
    token: string | undefined,
    report: PreviewReport,
  ): Promise<void> {
    const signed = await this.workflows.keyOf(report.appId);
    if (
      !signed ||
      !isPreviewReportToken(token, signed.key, signed.stackId, report)
    ) {
      throw new UnauthorizedException('Invalid preview token');
    }
    try {
      const build = await this.reported(report);
      if (build) await this.progress.settle(build, report);
    } catch (error) {
      this.logger.warn(
        `Preview build of ${report.appId} at ${report.commitSha.slice(0, 7)} reported and not settled yet: ${describeError(error)}`,
      );
    }
  }

  /** The build this commit already has, unless its image has been cleaned up since. */
  private async standing(
    subject: PreviewSubject,
    target: PreviewBuildTarget,
  ): Promise<PreviewBuild | null> {
    const build = await this.rows.live(subject.app.id, target);
    if (build?.status !== S.READY) return build ? viewOf(build) : null;
    const look = await this.images.look(
      { applicationId: subject.app.id, userId: subject.repository.userId },
      viewOf(build).image.ref,
      kindOf(build),
    );
    if (look.state !== 'gone') {
      const handed = await this.rows.handed(build);
      return handed.status === S.READY ? handed : null;
    }
    await this.builds.update(
      { id: build.id, status: S.READY },
      { status: S.EXPIRED },
    );
    return null;
  }

  private async releaseOf(
    subject: PreviewSubject,
    { commitSha, pullRequest, fork }: PreviewBuildTarget,
  ): Promise<PreviewBuild | null> {
    if (fork) return null;
    const { app } = subject;
    const release = await this.releases.findOne({
      where: {
        applicationId: app.id,
        commitSha,
        status: AppBuildStatus.COMPLETED,
        imageRef: Not(IsNull()),
        imageDigest: Not(IsNull()),
      },
      order: { createdAt: 'DESC' },
    });
    if (!release) return null;
    const ref = pinnedTo(release.imageRef, release.imageDigest);
    const look = await this.images.look(
      { applicationId: app.id, userId: subject.repository.userId },
      ref,
      'release',
    );
    if (look.state === 'gone') return null;
    return {
      id: null,
      applicationId: app.id,
      commitSha,
      pullRequest,
      fork: false,
      status: S.READY,
      image: { ref, digest: release.imageDigest },
      url: release.externalUrl ?? null,
      error: null,
    };
  }

  /** A run the pull request itself started, when it can still come to something: going on, or over with its image still there. */
  private async startedByGithub(
    { app, repository, workflow }: PreviewSubject,
    target: PreviewBuildTarget,
  ): Promise<PreviewRun | null> {
    if (target.fork || !workflow.automatic || !target.pullRequest) return null;
    const runs = await this.github.runsFor(
      repository,
      fileFor(target, app.slug),
      { commitSha: target.commitSha },
    );
    const run = runs.find(
      (run) =>
        isRunOf(target, run, { slug: app.slug, branch: workflow.branch }) &&
        (!run.completed || run.conclusion === 'success'),
    );
    if (!run?.completed) return run ?? null;
    const look = await this.images.look(
      { applicationId: app.id, userId: repository.userId },
      `${workflow.imageName}:${target.commitSha}`,
      'preview',
    );
    return look.state === 'there' ? run : null;
  }

  /** The build a report is about, recorded now when a pull request started it by itself. */
  private async reported(
    report: PreviewReport,
  ): Promise<PreviewBuildEntity | null> {
    const build = await this.rows.live(report.appId, {
      commitSha: report.commitSha,
      pullRequest: null,
      fork: false,
    });
    if (build) {
      const other = build.runId && build.runId !== report.runId;
      return other ? null : build;
    }
    const pullRequest = Number(report.pullRequest);
    if (report.event !== 'pull_request' || !pullRequest) return null;
    const { app, repository, workflow } = await this.workflows.subject(
      report.appId,
    );
    // One that came to an end already: its image may be gone since.
    const { runId } = report;
    if (await this.builds.exists({ where: { applicationId: app.id, runId } })) {
      return null;
    }
    const target = {
      commitSha: report.commitSha,
      branch: null,
      pullRequest,
      fork: false,
    };
    const run = await this.github.run(repository, report.runId);
    if (
      !run ||
      !isRunOf(target, run, { slug: app.slug, branch: workflow.branch })
    ) {
      return null;
    }
    return this.rows.record(app.id, target, run);
  }
}

function codeOf(error: unknown): string | undefined {
  if (!(error instanceof HttpException)) return undefined;
  return (error.getResponse() as { code?: string }).code;
}
