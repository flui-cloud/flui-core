import { HttpException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { GithubUnansweredError } from '../../applications/utils/reported-runs';
import {
  fluiImageName,
  forkImagesOf,
} from '../../flui-registry/registry-image';
import { describeError } from '../../shared/utils/error.util';
import { forkImageTag } from '../core/fork-workflow.core';
import {
  PreviewBuildStatus as S,
  PreviewRun,
  UNDERWAY,
  fileFor,
  isRunOf,
} from '../core/preview-build.core';
import {
  PreviewBuild,
  forkOf,
  kindOf,
  viewOf,
} from '../core/preview-build-view.core';
import { PreviewReport } from '../core/preview-workflow.core';
import { PreviewBuildEntity } from '../entities/preview-build.entity';
import { workflowMissing } from '../preview-errors';
import { ForkBuildsService } from './fork-builds.service';
import { PreviewBuildRowsService } from './preview-build-rows.service';
import { PreviewBuildTargetsService } from './preview-build-targets.service';
import { PreviewGithubService } from './preview-github.service';
import { PreviewImagesService } from './preview-images.service';
import {
  PreviewSubject,
  PreviewWorkflowsService,
} from './preview-workflows.service';

const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** How long GitHub may take to list a run before it is asked again. */
const START_GRACE_MS = 2 * 60_000;
const MOST_ATTEMPTS = 3;
/** Longer than a run may last, with its wait for a machine. */
const LONGEST_MS = 2 * 60 * 60_000;

/** Takes one build from being asked for to its image, or to why there is none. */
@Injectable()
export class PreviewBuildProgressService {
  constructor(
    @InjectRepository(PreviewBuildEntity)
    private readonly builds: Repository<PreviewBuildEntity>,
    private readonly workflows: PreviewWorkflowsService,
    private readonly github: PreviewGithubService,
    private readonly images: PreviewImagesService,
    private readonly forks: ForkBuildsService,
    private readonly rows: PreviewBuildRowsService,
    private readonly targets: PreviewBuildTargetsService,
  ) {}

  /** Counting the attempt first is what keeps two from asking GitHub at once. */
  async start(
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
      if (!build.fork) await this.targets.assertOwn(subject, build);
      const { id, commitSha, pullRequest } = build;
      const started = await this.github.start(
        repository,
        { file: fileFor(build, app.slug), branch: workflow.branch },
        { id, commitSha, pullRequest, artifact },
      );
      if (started) return;
    } catch (error) {
      if (error instanceof HttpException)
        await this.rows.fail(build, error.message);
      if (!(error instanceof GithubUnansweredError)) throw error;
      // It may have started all the same: "check" looks for it, and asks again if it did not.
      await this.rows.note(build, { errorMessage: error.message });
      return;
    }
    const why = `${workflow.branch} has no preview workflow. If Flui proposed it in a pull request, merge that first; otherwise set it up again.`;
    if (first) {
      // Nothing began, and whoever asks again finds no end of it.
      await this.builds.delete({ id: build.id, status: S.REQUESTED });
    } else await this.rows.fail(build, why);
    throw workflowMissing(app.name, why);
  }

  /** Asked again: whoever allows it may have changed their mind since. */
  private async artifactAgain(
    subject: PreviewSubject,
    build: PreviewBuildEntity,
  ): Promise<string> {
    await this.forks.assertAllowed(subject, build.pullRequest);
    return this.forks.artifactFor(subject, forkOf(build));
  }

  /** Asks GitHub how it is going and records it. Safe to repeat. */
  async settle(
    build: PreviewBuildEntity,
    report?: PreviewReport,
  ): Promise<PreviewBuild> {
    if (!UNDERWAY.includes(build.status)) return this.rows.handed(build);
    const late = Date.now() - build.createdAt.getTime() > LONGEST_MS;
    const subject = await this.workflows
      .subject(build.applicationId)
      .catch((error) => {
        if (error instanceof HttpException) return error;
        throw error;
      });
    if (subject instanceof HttpException) {
      return this.rows.fail(build, subject.message);
    }

    let run: PreviewRun | null;
    try {
      run = await this.runOf(subject, build, report);
    } catch (error) {
      if (!late && !(error instanceof HttpException)) throw error;
      return this.rows.fail(build, describeError(error));
    }
    if (!run) return this.startAgain(subject, build, late);

    await this.rows.note(build, {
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
      return this.rows.fail(build, `The build ended as "${run.conclusion}".`);
    }
    if (!run.completed && report?.status !== 'success') {
      return late
        ? this.rows.fail(build, 'The build did not end in time.')
        : this.rows.get(build.id);
    }
    return this.finish(subject, build.id, run, late);
  }

  /** GitHub has no run of it: asked for once more, unless it had its chances. */
  private async startAgain(
    subject: PreviewSubject,
    build: PreviewBuildEntity,
    late: boolean,
  ): Promise<PreviewBuild> {
    if (late || (build.attempts >= MOST_ATTEMPTS && this.waited(build))) {
      return this.rows.fail(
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
    return this.rows.get(build.id);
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
    const build = await this.rows.byId(id);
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
        return this.rows.fail(
          build,
          'The build ended well, but its image is not in the registry.',
        );
      }
      const why = `The build ended well, but Flui could not read its image: ${look.state === 'unknown' ? look.reason : ''}`;
      if (late) return this.rows.fail(build, why);
      await this.rows.note(build, { errorMessage: why });
      return this.rows.get(id);
    }
    await this.rows.note(build, {
      status: S.READY,
      imageRef,
      imageDigest: digest,
      errorMessage: null,
      completedAt: new Date(),
      usedAt: new Date(),
    });
    await this.images.cleanUp(app.id, repository.userId);
    return this.rows.get(id);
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
}
