import {
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { pinnedTo } from '../../applications/utils/image-digest.util';
import { GithubUnansweredError } from '../../applications/utils/reported-runs';
import {
  fluiImageName,
  forkImagesOf,
} from '../../flui-registry/registry-image';
import { describeError } from '../../shared/utils/error.util';
import { isBranchName } from '../../stacks/core/copy-versions.core';
import {
  PreviewBuildStatus as S,
  PreviewRun,
  UNDERWAY,
  fileFor,
  isRunOf,
  isStillHead,
} from '../core/preview-build.core';
import { forkImageTag } from '../core/fork-workflow.core';
import {
  PreviewReport,
  isPreviewReportToken,
} from '../core/preview-workflow.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';
import {
  PREVIEW_REPOSITORY_CHANGED_CODE,
  forkRefused,
  versionUnknown,
  workflowMissing,
} from '../preview-errors';
import { ForkBuildsService } from './fork-builds.service';
import { PreviewGithubService } from './preview-github.service';
import { PreviewImagesService } from './preview-images.service';
import {
  PreviewSubject,
  PreviewWorkflowsService,
} from './preview-workflows.service';

export interface PreviewBuildRequest {
  applicationId: string;
  from: 'branch' | 'commit' | 'pull_request';
  /** The name of the branch, the commit, or the number of the pull request. */
  ref: string;
  /** For a commit no branch ends with: one that has it, by name. The default branch when not said. */
  branch?: string;
  /**
   * Said only by who runs it as code nobody here answers for. Without it a
   * pull request of another repository is refused, whatever the stack allows.
   */
  mayBeFork?: true;
}

export interface PreviewBuild {
  /** Null when a release was already built from that commit, and serves. */
  id: string | null;
  applicationId: string;
  commitSha: string;
  pullRequest: number | null;
  /** Its code is from another repository. */
  fork: boolean;
  status: S;
  /** Set once it is ready. `ref` names the image by its content. */
  image: { ref: string; digest: string } | null;
  url: string | null;
  error: string | null;
}

interface Target {
  commitSha: string;
  /** A branch it is on, when that is known. */
  branch: string | null;
  pullRequest: number | null;
  fork: boolean;
}

const COMMIT = /^[0-9a-f]{7,40}$/i;
const PULL_REQUEST = /^#?([1-9]\d{0,8})$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** How long GitHub may take to list a run before it is asked again. */
const START_GRACE_MS = 2 * 60_000;
const MOST_ATTEMPTS = 3;
/** Longer than a run may last, with its wait for a machine. */
const LONGEST_MS = 2 * 60 * 60_000;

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
  ) {}

  /**
   * The build of what is asked for: the one there is, or a new one. Asked
   * twice, even at once, it is the same build.
   */
  async request(asked: PreviewBuildRequest): Promise<PreviewBuild> {
    const subject = await this.workflows.subject(asked.applicationId);
    const target = await this.targetOf(subject, asked);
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
    const build = await this.record(subject.app.id, target, run);
    if (!run) await this.start(subject, build, true, artifact);
    return viewOf(await this.byId(build.id));
  }

  /** The same, only when it is there already: nothing is built for it. */
  async built(asked: PreviewBuildRequest): Promise<PreviewBuild | null> {
    const subject = await this.workflows.subject(asked.applicationId);
    const target = await this.targetOf(subject, asked);
    if (target.fork) throw forkRefused(target.pullRequest);
    const known = await this.standing(subject, target);
    return known?.status === S.READY ? known : this.releaseOf(subject, target);
  }

  async get(id: string): Promise<PreviewBuild> {
    return this.handed(await this.byId(id));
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
    return this.settle(await this.byId(id));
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
      if (build) await this.settle(build, report);
    } catch (error) {
      this.logger.warn(
        `Preview build of ${report.appId} at ${report.commitSha.slice(0, 7)} reported and not settled yet: ${describeError(error)}`,
      );
    }
  }

  private async targetOf(
    { app, repository, workflow }: PreviewSubject,
    { from, ref, branch }: PreviewBuildRequest,
  ): Promise<Target> {
    const { repositoryFullName } = repository;
    if (from === 'pull_request') {
      const number = Number(PULL_REQUEST.exec(ref)?.[1] ?? 0);
      const found =
        number && (await this.github.pullRequest(repository, number));
      if (!found) {
        throw versionUnknown(
          `${repositoryFullName} has no pull request "${ref}".`,
        );
      }
      return {
        commitSha: found.headSha,
        // Theirs, which says nothing of a branch here.
        branch: found.fork ? null : found.headBranch,
        pullRequest: number,
        fork: found.fork,
      };
    }
    if (from === 'branch') {
      const head =
        isBranchName(ref) && (await this.github.branchHead(repository, ref));
      if (!head) {
        throw versionUnknown(`${repositoryFullName} has no branch "${ref}".`);
      }
      return { commitSha: head, branch: ref, pullRequest: null, fork: false };
    }
    const on = branch ?? workflow.branch;
    const own =
      COMMIT.test(ref) &&
      isBranchName(on) &&
      (await this.github.ownCommit(repository, ref.toLowerCase(), on));
    if (!own) {
      throw versionUnknown(
        `Flui could not find commit "${ref}" on ${on} or at the end of another branch of ${repositoryFullName}. If it is on another branch, name it; ${app.name} is only built from its own repository.`,
      );
    }
    return { commitSha: own, branch: on, pullRequest: null, fork: false };
  }

  /** The build this commit already has, unless its image has been cleaned up since. */
  private async standing(
    subject: PreviewSubject,
    target: Target,
  ): Promise<PreviewBuild | null> {
    const build = await this.live(subject.app.id, target);
    if (build?.status !== S.READY) return build ? viewOf(build) : null;
    const look = await this.images.look(
      { applicationId: subject.app.id, userId: subject.repository.userId },
      viewOf(build).image.ref,
      kindOf(build),
    );
    if (look.state !== 'gone') {
      const handed = await this.handed(build);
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
    { commitSha, pullRequest, fork }: Target,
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
    target: Target,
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

  private async record(
    applicationId: string,
    target: Target,
    run: PreviewRun | null,
  ): Promise<PreviewBuildEntity> {
    await this.builds
      .createQueryBuilder()
      .insert()
      .values({
        applicationId,
        ...target,
        status: run ? S.BUILDING : S.REQUESTED,
        ...(run ? { runId: run.id, runUrl: run.url, event: run.event } : {}),
      })
      .orIgnore()
      .execute();
    const build = await this.live(applicationId, target);
    if (!build) throw new Error('The preview build was not recorded');
    return build;
  }

  /** Counting the attempt first is what keeps two from asking GitHub at once. */
  private async start(
    subject: PreviewSubject,
    build: PreviewBuildEntity,
    first: boolean,
    found?: string,
  ): Promise<void> {
    const { app, repository, workflow } = subject;
    if (first && build.attempts > 0) return;
    const { affected } = await this.builds.update(
      { id: build.id, status: S.REQUESTED, attempts: build.attempts },
      { attempts: build.attempts + 1, askedAt: new Date() },
    );
    if (!affected) return;
    try {
      const artifact = build.fork
        ? (found ?? (await this.artifactAgain(subject, build)))
        : undefined;
      if (!build.fork) await this.assertOwn(subject, build);
      const { id, commitSha, pullRequest } = build;
      const started = await this.github.start(
        repository,
        { file: fileFor(build, app.slug), branch: workflow.branch },
        { id, commitSha, pullRequest, artifact },
      );
      if (started) return;
    } catch (error) {
      if (error instanceof HttpException) await this.fail(build, error.message);
      if (!(error instanceof GithubUnansweredError)) throw error;
      // It may have started all the same: "check" looks for it, and asks again if it did not.
      await this.note(build, { errorMessage: error.message });
      return;
    }
    const why = `${workflow.branch} has no preview workflow. If Flui proposed it in a pull request, merge that first; otherwise set it up again.`;
    if (first) {
      // Nothing began, and whoever asks again finds no end of it.
      await this.builds.delete({ id: build.id, status: S.REQUESTED });
    } else await this.fail(build, why);
    throw workflowMissing(app.name, why);
  }

  private async assertOwn(
    { repository, workflow }: PreviewSubject,
    { commitSha, branch }: PreviewBuildEntity,
  ): Promise<void> {
    const own = await this.github.ownCommit(
      repository,
      commitSha,
      branch ?? workflow.branch,
    );
    if (own) return;
    throw versionUnknown(
      `Commit ${commitSha.slice(0, 7)} is no longer on a branch of ${repository.repositoryFullName}.`,
    );
  }

  /** Asked again: whoever allows it may have changed their mind since. */
  private async artifactAgain(
    subject: PreviewSubject,
    build: PreviewBuildEntity,
  ): Promise<string> {
    await this.forks.assertAllowed(subject, build.pullRequest);
    return this.forks.artifactFor(subject, forkOf(build));
  }

  private async settle(
    build: PreviewBuildEntity,
    report?: PreviewReport,
  ): Promise<PreviewBuild> {
    if (!UNDERWAY.includes(build.status)) return this.handed(build);
    const late = Date.now() - build.createdAt.getTime() > LONGEST_MS;
    const subject = await this.workflows
      .subject(build.applicationId)
      .catch((error) => {
        if (error instanceof HttpException) return error;
        throw error;
      });
    if (subject instanceof HttpException) {
      return this.fail(build, subject.message);
    }

    let run: PreviewRun | null;
    try {
      run = await this.runOf(subject, build, report);
    } catch (error) {
      if (!late && !(error instanceof HttpException)) throw error;
      return this.fail(build, describeError(error));
    }
    if (!run) {
      if (late || (build.attempts >= MOST_ATTEMPTS && this.waited(build))) {
        return this.fail(
          build,
          ['GitHub did not start the build.', build.errorMessage]
            .filter(Boolean)
            .join(' '),
        );
      }
      if (this.waited(build)) {
        await this.start(subject, build, false).catch((error) => {
          // Recorded as the end of it: no later attempt would change that.
          if (!(error instanceof HttpException)) throw error;
        });
      }
      return this.get(build.id);
    }

    await this.note(build, {
      status: S.BUILDING,
      runId: run.id,
      runUrl: run.url,
      event: run.event,
      errorMessage: null,
      ...(report && DIGEST.test(report.imageDigest)
        ? { reportedDigest: report.imageDigest }
        : {}),
    });
    if (run.completed && run.conclusion !== 'success') {
      return this.fail(build, `The build ended as "${run.conclusion}".`);
    }
    if (!run.completed && report?.status !== 'success') {
      return late
        ? this.fail(build, 'The build did not end in time.')
        : this.get(build.id);
    }
    return this.finish(subject, build.id, run, late);
  }

  private waited({ askedAt }: PreviewBuildEntity): boolean {
    return !askedAt || Date.now() - askedAt.getTime() > START_GRACE_MS;
  }

  private async finish(
    subject: PreviewSubject,
    id: string,
    run: PreviewRun,
    late: boolean,
  ): Promise<PreviewBuild> {
    const build = await this.byId(id);
    const tag = build.fork
      ? forkImageTag(build.pullRequest, build.commitSha)
      : build.commitSha;
    const { app, repository, workflow } = subject;
    const name = build.fork
      ? fluiImageName(workflow.registryHost, forkImagesOf(app.id))
      : workflow.imageName;
    const imageRef = `${name}:${tag}`;
    const look = await this.images.look(
      { applicationId: app.id, userId: repository.userId },
      imageRef,
      kindOf(build),
    );
    let digest = look.state === 'there' ? look.digest : null;
    // Its run is over and did well, so what it said it pushed is what there is.
    if (look.state === 'unknown' && run.completed)
      digest = build.reportedDigest;
    if (!digest) {
      if (!run.completed) return viewOf(build);
      if (look.state === 'gone') {
        return this.fail(
          build,
          'The build ended well, but its image is not in the registry.',
        );
      }
      const why = `The build ended well, but Flui could not read its image: ${look.state === 'unknown' ? look.reason : ''}`;
      if (late) return this.fail(build, why);
      await this.note(build, { errorMessage: why });
      return this.get(id);
    }
    await this.note(build, {
      status: S.READY,
      imageRef,
      imageDigest: digest,
      errorMessage: null,
      completedAt: new Date(),
      usedAt: new Date(),
    });
    await this.images.cleanUp(app.id, repository.userId);
    return this.get(id);
  }

  private async runOf(
    { app, repository, workflow }: PreviewSubject,
    build: PreviewBuildEntity,
    report?: PreviewReport,
  ): Promise<PreviewRun | null> {
    const from = { slug: app.slug, branch: workflow.branch };
    const known = build.runId ?? report?.runId;
    if (known) {
      const run = await this.github.run(repository, known);
      if (run && isRunOf(build, run, from)) return run;
      if (build.runId) return null;
    }
    const file = fileFor(build, app.slug);
    const runs = await this.github.runsFor(repository, file, { id: build.id });
    return runs.find((run) => isRunOf(build, run, from)) ?? null;
  }

  /** The build a report is about, recorded now when a pull request started it by itself. */
  private async reported(
    report: PreviewReport,
  ): Promise<PreviewBuildEntity | null> {
    const build = await this.live(report.appId, {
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
    return this.record(app.id, target, run);
  }

  /** Notes that somebody has the image now, so the cleanup leaves it for a while. */
  private async handed(build: PreviewBuildEntity): Promise<PreviewBuild> {
    if (build.status !== S.READY) return viewOf(build);
    const { affected } = await this.builds.update(
      { id: build.id, status: S.READY },
      { usedAt: new Date() },
    );
    return viewOf(affected ? build : await this.byId(build.id));
  }

  private live(
    applicationId: string,
    { commitSha, pullRequest, fork }: Omit<Target, 'branch'>,
  ): Promise<PreviewBuildEntity | null> {
    return this.builds.findOne({
      where: {
        applicationId,
        commitSha,
        fork,
        ...(fork ? { pullRequest } : {}),
        status: In([...UNDERWAY, S.READY]),
      },
    });
  }

  private async byId(id: string): Promise<PreviewBuildEntity> {
    const build = await this.builds.findOne({ where: { id } });
    if (!build) throw new NotFoundException('Preview build not found');
    return build;
  }

  /** Nothing is written over a build that has ended. */
  private async note(
    { id }: PreviewBuildEntity,
    facts: Partial<PreviewBuildEntity>,
  ): Promise<void> {
    await this.builds.update({ id, status: In(UNDERWAY) }, facts);
  }

  private async fail(
    build: PreviewBuildEntity,
    errorMessage: string,
  ): Promise<PreviewBuild> {
    await this.note(build, {
      status: S.FAILED,
      errorMessage,
      completedAt: new Date(),
    });
    return this.get(build.id);
  }
}

function codeOf(error: unknown): string | undefined {
  if (!(error instanceof HttpException)) return undefined;
  return (error.getResponse() as { code?: string }).code;
}

const kindOf = ({ fork }: Pick<PreviewBuildEntity, 'fork'>) =>
  fork ? 'fork' : 'preview';

const forkOf = ({
  pullRequest: number,
  commitSha: headSha,
}: Pick<PreviewBuildEntity, 'pullRequest' | 'commitSha'>) => ({
  number,
  headSha,
});

function viewOf(build: PreviewBuildEntity): PreviewBuild {
  const ready = build.status === S.READY && build.imageRef && build.imageDigest;
  return {
    id: build.id,
    applicationId: build.applicationId,
    commitSha: build.commitSha,
    pullRequest: build.pullRequest,
    fork: build.fork,
    status: build.status,
    image: ready
      ? {
          ref: pinnedTo(build.imageRef, build.imageDigest),
          digest: build.imageDigest,
        }
      : null,
    url: build.runUrl,
    error: build.errorMessage,
  };
}
