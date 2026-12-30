import { Injectable, Inject, forwardRef, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { RepositoriesRepository } from '../../repositories/repositories/repositories.repository';
import {
  GitHubWorkflowService,
  WorkflowRunStatus,
  fluiWorkflowFileName,
} from '../../repositories/services/github-workflow.service';
import {
  ApplicationDeployService,
  ReleaseOvertakenError,
} from './application-deploy.service';
import { automaticReleaseRefusal, isFirstRelease } from './release-gate.core';
import {
  GithubUnansweredError,
  githubUserOf,
  NOT_CONNECTED,
  NOT_LISTED,
  ReportedRuns,
  STILL_RUNNING,
} from '../utils/reported-runs';
import { wasEverRolledOut } from '../utils/rolled-out';
import {
  BuiltContent,
  FinishedBuild,
  isRunning,
  ranAgain,
} from '../utils/built-content';
import {
  GithubBuildRows,
  ReportedBuild,
  UNCONFIRMED_HOURS,
} from '../utils/github-build-rows';
import { pinnedTo, sameTag } from '../utils/image-digest.util';
import { triesAgainAt } from '../../stacks/release-hold';
import { ApplicationSourceDeployService } from './application-source-deploy.service';
import { ApplicationEventsGateway } from '../gateway/application-events.gateway';
import { ImageRegistryService } from '../../image-registry/services/image-registry.service';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationManifest } from '../interfaces/application-manifest.interface';
import { GitBuildSourceConfig } from '../interfaces/source-config.interface';
import { composeBuiltImageRef, imageOfBuild } from '../utils/image-ref.util';
import { ApplicationStatus } from '../enums/application-status.enum';
import { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { BuildProvider } from '../../app-builds/enums/build-provider.enum';

/**
 * Hard cap on how long an app may stay in AWAITING_BUILD before we mark it
 * FAILED. Covers stuck / lost workflows and protects against zombie apps.
 */
export const BUILD_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

/** How long GitHub may take to list a run before its absence is believed. */
const RUN_LISTING_GRACE_MS = 10 * 60 * 1000;

const RELEASE_ATTEMPTS = 3;

interface BuildToRelease extends FinishedBuild {
  /** The branch the application follows. */
  branch: string;
  buildId: string | null;
  refType?: 'branch' | 'tag' | null;
}

interface ReleasePlan {
  /** The content its tag means now. */
  imageDigest?: string | null;
  /** Its tag was released before with another content, so the tag alone would change nothing. */
  again?: boolean;
  /** The `flui.yaml` of the built commit, to bring the application to first. */
  manifest: ApplicationManifest | null;
}

/** Whether a finished run is the one the application waits, or waited, for. */
function waitsFor(app: ApplicationEntity, runId: string): boolean {
  return (
    app.status === ApplicationStatus.AWAITING_BUILD ||
    (app.status === ApplicationStatus.FAILED && app.workflowRunId === runId)
  );
}

/**
 * Core reconciler for apps in AWAITING_BUILD state. Owns the GitHub-polling
 * logic and the transition into PROVISIONING (or FAILED) once a build result
 * is known.
 *
 * This service is the single source of truth for "is the build done?" —
 * all three entry points delegate here:
 *   1. Background Bull repeat job (application-build-watch queue)
 *   2. Frontend-driven polling via GET /applications/:id/workflow-status
 *   3. The notification its workflow sends (fast path, when reachable)
 *
 * The image reference is fully deterministic from (owner, slug, commit sha),
 * which is what makes the webhook optional: given just the GitHub run we can
 * compute exactly the imageRef the build pushed and trigger the deploy
 * ourselves, no notification needed.
 */
@Injectable()
export class ApplicationBuildWatcherService {
  private readonly logger = new Logger(ApplicationBuildWatcherService.name);
  private readonly rows: GithubBuildRows;
  private readonly runs: ReportedRuns;
  private readonly content: BuiltContent;

  constructor(
    private readonly applicationsRepository: ApplicationsRepository,
    private readonly repositoriesRepository: RepositoriesRepository,
    private readonly githubWorkflowService: GitHubWorkflowService,
    private readonly applicationDeployService: ApplicationDeployService,
    private readonly eventsGateway: ApplicationEventsGateway,
    @Inject(forwardRef(() => ImageRegistryService))
    private readonly imageRegistryService: ImageRegistryService,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operationRepository: Repository<InfrastructureOperationEntity>,
    @InjectRepository(AppBuildEntity)
    private readonly appBuildRepository: Repository<AppBuildEntity>,
    @Inject(forwardRef(() => ApplicationSourceDeployService))
    private readonly applicationSourceDeployService: ApplicationSourceDeployService,
  ) {
    this.rows = new GithubBuildRows(appBuildRepository);
    this.runs = new ReportedRuns(githubWorkflowService);
    this.content = new BuiltContent(operationRepository, (app, imageRef) =>
      this.imageRegistryService.digestOfTag(app, imageRef),
    );
  }

  /**
   * Reconcile all apps currently stuck in AWAITING_BUILD. Called on every
   * watcher tick; query is a single indexed lookup, so running even every
   * 30 seconds is cheap on a cold cluster.
   */
  async reconcileAll(): Promise<void> {
    const apps = await this.applicationsRepository.findAwaitingBuild();
    if (apps.length > 0) {
      this.logger.log(
        `[build-watch] tick: reconciling ${apps.length} app(s) in AWAITING_BUILD`,
      );
      for (const app of apps) {
        try {
          await this.reconcileBuildStatus(app);
        } catch (err) {
          this.logger.error(
            `[build-watch] Reconcile failed for app ${app.id} (${app.name}): ${err.message}`,
            err.stack,
          );
        }
      }
    }

    const liveApps = await this.applicationsRepository.findLiveGitBuildApps();
    if (liveApps.length > 0) {
      this.logger.debug(
        `[build-watch] tick: scanning ${liveApps.length} live app(s) for new commits`,
      );
      for (const app of liveApps) {
        try {
          await this.discoverAndReconcileLiveBuild(app);
        } catch (err) {
          this.logger.error(
            `[build-watch] Live discover failed for app ${app.id} (${app.name}): ${err.message}`,
            err.stack,
          );
        }
      }
    }

    if (apps.length === 0 && liveApps.length === 0) {
      this.logger.debug('[build-watch] tick: no apps to scan');
    }

    await this.confirmRecordedBuilds();
  }

  /** Comes back to builds that were reported while GitHub did not answer. */
  private async confirmRecordedBuilds(): Promise<void> {
    for (const build of await this.rows.due()) {
      try {
        const app = await this.applicationsRepository.findById(
          build.applicationId,
        );
        if (!app) continue;
        await this.settleReportedBuild(app, {
          commitSha: build.commitSha,
          branch: build.branch,
          runId: build.externalRunId,
          refType: build.refType,
          imageRef: build.imageRef,
          imageDigest: build.imageDigest,
        });
      } catch (err) {
        this.logger.warn(
          `[build-watch] Build ${build.id} not confirmed yet: ${err.message}`,
        );
        await this.rows.noteUnconfirmed(
          build.id,
          err instanceof GithubUnansweredError
            ? err.message
            : build.errorMessage,
        );
      }
    }
    await this.rows.closeUnconfirmed();
  }

  /**
   * A build its own workflow says is finished. Nothing in the message is taken
   * at its word: GitHub is asked for the run, its branch and its commit, and a
   * build it cannot confirm yet stays recorded for the periodic check.
   */
  async handleReportedBuild(
    app: ApplicationEntity,
    report: ReportedBuild,
  ): Promise<void> {
    try {
      await this.settleReportedBuild(app, report);
    } catch (err) {
      const at = triesAgainAt(err);
      if (at) {
        // The build is recorded, and every tick meets it again until it is released.
        this.logger.log(
          `[build-watch] ${app.name} is released from ${at.toISOString()} on: it is stopped while its data is copied`,
        );
        return;
      }
      if (!(err instanceof GithubUnansweredError)) throw err;
      await this.applicationsRepository.withAppTurn(app.id, () =>
        this.rows.recordUnconfirmed(app.id, report, err.message),
      );
      this.logger.warn(
        `[build-watch] GitHub did not confirm the build of ${app.name} at ${report.commitSha.slice(0, 7)} (${err.message}); recorded, to be checked again`,
      );
    }
  }

  private async settleReportedBuild(
    app: ApplicationEntity,
    report: ReportedBuild,
  ): Promise<void> {
    const source = app.sourceConfig as GitBuildSourceConfig | undefined;
    const repository = source?.repositoryId
      ? await this.repositoriesRepository.findOwnedById(
          source.repositoryId,
          app.userId,
        )
      : null;
    if (!repository) throw new GithubUnansweredError(NOT_CONNECTED);

    const branch = source.branch || repository.defaultBranch || 'main';
    const run = await this.runs.find(app, repository, report);
    if (!run) return this.dropUnknownBuild(app, report);

    // The notification is a step of the run it reports, so that run is normally
    // still going when it arrives; once it has ended, GitHub's verdict counts.
    let outcome = report.outcome;
    if (run.status === 'completed') {
      outcome = run.conclusion === 'success' ? 'success' : 'failed';
    }
    // Confirmed, and still going: nothing to settle until it ends.
    if (!outcome) throw new GithubUnansweredError(STILL_RUNNING);

    if (outcome === 'failed') {
      const reason = `The build failed on branch ${report.branch} (commit ${report.commitSha.slice(0, 7)}): ${run.url}`;
      await this.inTurn(app.id, async (current) => {
        const requested = await this.isRequestedBuild(
          current,
          run,
          branch,
          report,
        );
        await this.rows.recordConfirmed(app.id, run, {
          ...report,
          outcome,
          imageRef: null,
        });
        if (requested) await this.writeBuildFailed(current, reason);
      });
      this.announceFailedBuild(app.id, reason, run);
      return;
    }

    const fromTag = report.refType
      ? report.refType === 'tag'
      : report.branch !== branch;
    const imageRef = imageOfBuild({
      reported: report.imageRef,
      composed: composeBuiltImageRef(app, repository, run.headSha.slice(0, 7)),
      subPath: source.subPath,
      fromTag,
    });
    const build = {
      branch,
      imageRef,
      refType: report.refType,
      reported: report.outcome !== undefined,
      imageDigest: report.imageDigest,
    };
    const plan = await this.prepareRelease(app, run, {
      ...build,
      requested: await this.isRequestedBuild(app, run, branch, report),
    });
    await this.inTurn(app.id, async (current) => {
      const requested = await this.isRequestedBuild(
        current,
        run,
        branch,
        report,
      );
      const buildId = await this.rows.recordConfirmed(app.id, run, {
        ...report,
        outcome,
        imageRef,
      });
      await this.recordImage(
        app.id,
        { imageRef, imageDigest: plan?.imageDigest ?? report.imageDigest },
        run,
        report.branch,
        false,
      );
      this.announceBuild(app.id, run, imageRef);
      if (!plan) return;
      await this.releaseBuild(
        current,
        run,
        { ...build, buildId, requested },
        plan,
      );
    });
  }

  /** The application as it is once its turn has come. */
  private async inTurn(
    appId: string,
    work: (app: ApplicationEntity) => Promise<void>,
  ): Promise<void> {
    await this.applicationsRepository.withAppTurn(appId, async () => {
      const current = await this.applicationsRepository.findById(appId);
      if (current) await work(current);
    });
  }

  /**
   * What the release needs from GitHub, read before taking the turn. Null when
   * the build is not to be released: if that changes by the time the turn comes,
   * the periodic check finds it.
   */
  private async prepareRelease(
    app: ApplicationEntity,
    run: WorkflowRunStatus,
    build: Omit<BuildToRelease, 'buildId'>,
  ): Promise<ReleasePlan | null> {
    const content = await this.content.of(app, build);
    const { refusal } = await this.whyNotRelease(app, run, {
      ...build,
      imageDigest: content.imageDigest,
    });
    if (refusal) {
      this.logRefusal(app, build.imageRef, refusal);
      return null;
    }
    const manifest =
      await this.applicationSourceDeployService.readManifestAtCommit(
        app.id,
        run.headSha,
        run.headBranch ?? build.branch,
      );
    return { manifest, ...content };
  }

  private logRefusal(
    app: ApplicationEntity,
    imageRef: string,
    refusal: string,
  ): void {
    this.logger.log(
      `[build-watch] ${app.name}: ${imageRef} is available but was not released, because ${refusal}`,
    );
  }

  private async dropUnknownBuild(
    app: ApplicationEntity,
    report: ReportedBuild,
  ): Promise<void> {
    const known = await this.rows.ofRun(app.id, {
      runId: report.runId,
      headSha: report.commitSha,
    });
    const reportedAt = known?.createdAt.getTime() ?? Date.now();
    // GitHub takes a while to list a run by its commit, and has none to look up
    // by number when the workflow did not say which run it was.
    if (!report.runId && Date.now() - reportedAt < RUN_LISTING_GRACE_MS) {
      throw new GithubUnansweredError(NOT_LISTED);
    }
    this.logger.warn(
      `[build-watch] GitHub has no build of ${app.name} on ${report.branch} at ${report.commitSha.slice(0, 7)}; ignored`,
    );
    if (known && !report.outcome) await this.rows.reject(known);
  }

  /**
   * Whether this is the build somebody asked Flui for. That one is released
   * whatever the automatic setting says; any other build that ends while the
   * application waits is not.
   */
  private async isRequestedBuild(
    app: ApplicationEntity,
    run: WorkflowRunStatus,
    branch: string,
    { refType }: ReportedBuild,
  ): Promise<boolean> {
    if (!waitsFor(app, run.runId)) return false;
    if (app.workflowRunId) return app.workflowRunId === run.runId;
    if (refType === 'tag') return false;
    const asked = await this.rows.active(app.id);
    return asked?.commitSha
      ? asked.commitSha === run.headSha && asked.branch === run.headBranch
      : run.headBranch === branch;
  }

  /**
   * The one way a finished build becomes a release, whoever noticed it first.
   * The decision holds for the generation it was taken on: when another
   * release gets there in between, it is taken again.
   */
  private async releaseBuild(
    app: ApplicationEntity,
    run: WorkflowRunStatus,
    build: BuildToRelease,
    { manifest, again, imageDigest = build.imageDigest }: ReleasePlan,
  ): Promise<void> {
    const imageRef = again
      ? pinnedTo(build.imageRef, imageDigest)
      : build.imageRef;
    let current: ApplicationEntity | null = app;
    let applied = !manifest;
    for (let attempt = 0; current && attempt < RELEASE_ATTEMPTS; attempt++) {
      const requested = build.requested && waitsFor(current, run.runId);
      const { refusal } = await this.whyNotRelease(current, run, {
        ...build,
        requested,
        imageDigest,
      });
      if (refusal) {
        this.logRefusal(app, build.imageRef, refusal);
        return;
      }

      if (!applied) {
        await this.applicationSourceDeployService.applyManifest(
          app.id,
          run.headSha,
          manifest,
        );
        applied = true;
      }

      try {
        await this.applicationDeployService.triggerDeployWithImage(
          app.id,
          imageRef,
          app.userId,
          {
            buildId: build.buildId,
            origin: requested ? 'ci' : 'push',
            expectedGeneration: current.desiredImageGeneration ?? 0,
            ...(imageDigest ? { builtDigest: imageDigest } : {}),
          },
        );
        await this.recordImage(
          app.id,
          { imageRef: build.imageRef, imageDigest },
          run,
          build.branch,
          true,
        );
        return;
      } catch (err) {
        if (!(err instanceof ReleaseOvertakenError)) throw err;
        current = await this.applicationsRepository.findById(app.id);
        // Whoever got there first released this same build.
        if (isRunning(current, imageRef)) return;
      }
    }
    this.logger.warn(
      `[build-watch] ${app.name}: ${build.imageRef} was not released, other releases kept coming first`,
    );
  }

  private async whyNotRelease(
    app: ApplicationEntity,
    run: WorkflowRunStatus,
    build: Omit<BuildToRelease, 'buildId'>,
  ): Promise<{ refusal: string | null }> {
    const newest = await this.rows.newestAccepted(
      app.id,
      build.branch,
      run.runId,
    );
    const refusal = automaticReleaseRefusal({
      app,
      requested: build.requested,
      build: { ...run, refType: build.refType },
      branch: build.branch,
      newest: newest && {
        runId: newest.externalRunId,
        runNumber: newest.runNumber,
      },
    });
    if (refusal || build.requested || isFirstRelease(app)) {
      return { refusal };
    }
    const released = await wasEverRolledOut(
      this.operationRepository,
      app.id,
      build,
    );
    return { refusal: released ? 'it was already released once' : null };
  }

  private async recordImage(
    appId: string,
    image: { imageRef: string; imageDigest?: string | null },
    run: WorkflowRunStatus,
    branch: string,
    released: boolean,
  ): Promise<void> {
    try {
      await this.imageRegistryService.recordImage({
        appId,
        imageRef: image.imageRef,
        ...(image.imageDigest ? { imageDigest: image.imageDigest } : {}),
        commitSha: run.headSha,
        branch,
        released,
      });
    } catch (err) {
      this.logger.warn(
        `[build-watch] Failed to record image for ${appId}: ${err.message}`,
      );
    }
  }

  private announceBuild(
    appId: string,
    run: WorkflowRunStatus,
    imageRef: string,
  ): void {
    this.eventsGateway.emitBuildCompleted(appId, {
      appId,
      buildId: run.runId,
      imageRef,
      duration: 0,
      timestamp: new Date(),
    });
  }

  private announceFailedBuild(
    appId: string,
    reason: string,
    run?: WorkflowRunStatus,
  ): void {
    this.eventsGateway.emitBuildFailed(appId, {
      appId,
      buildId: run?.runId ?? 'unknown',
      operationId: 'build-watch',
      error: reason,
      timestamp: new Date(),
    });
  }

  /**
   * Discovers a new GHA run on a live app's branch and either creates a fresh
   * AppBuild row (if the run is new) or syncs the existing one. When the run
   * has already concluded with success, idempotently triggers a deploy with
   * the new imageRef — the deploy service has its own dedup check.
   */
  private async discoverAndReconcileLiveBuild(
    app: ApplicationEntity,
  ): Promise<void> {
    const sourceConfig = app.sourceConfig as
      | { type?: string; repositoryId?: string; branch?: string }
      | undefined;
    const repositoryId = sourceConfig?.repositoryId;
    if (!repositoryId) return;

    const repository = await this.repositoriesRepository.findOwnedById(
      repositoryId,
      app.userId,
    );
    if (!repository) return;

    const branch = sourceConfig?.branch || repository.defaultBranch || 'main';

    let run: WorkflowRunStatus | null = null;
    try {
      run = await this.githubWorkflowService.getLatestWorkflowRun(
        githubUserOf(app, repository),
        repository.owner,
        repository.repositoryName,
        branch,
        undefined,
        fluiWorkflowFileName(app.slug),
      );
    } catch (err) {
      this.logger.warn(
        `[build-watch] live discover GitHub query failed for app ${app.id}: ${err.message}`,
      );
      return;
    }
    if (!run) return;

    const succeeded =
      run.status === 'completed' && run.conclusion === 'success' && run.headSha;
    const build = {
      branch,
      imageRef: succeeded
        ? composeBuiltImageRef(app, repository, run.headSha.slice(0, 7))
        : null,
      refType: 'branch' as const,
      requested: false,
      reported: false,
    };

    const recorded = await this.rows.ofRun(app.id, run);
    const live = succeeded && sameTag(app.imageRef, build.imageRef);
    const look = await this.content.toLookAt(app, run, recorded, build, live);
    if (!look) return;
    const { imageDigest } = look;

    const found = { ...build, imageDigest };
    const plan = succeeded ? await this.prepareRelease(app, run, found) : null;
    await this.inTurn(app.id, (current) =>
      this.settleDiscoveredBuild(current, run, found, plan),
    );
  }

  private async settleDiscoveredBuild(
    app: ApplicationEntity,
    run: WorkflowRunStatus,
    build: Omit<BuildToRelease, 'buildId'>,
    plan: ReleasePlan | null,
  ): Promise<void> {
    const { branch, imageRef } = build;
    const known = await this.rows.ofRun(app.id, run);
    if (known) {
      await this.rows.sync(app.id, run);
    } else {
      this.logger.log(
        `[build-watch] discovered new run ${run.runId} for live app ${app.name} (commit=${run.headSha?.slice(0, 7)})`,
      );
      await this.rows.recordDiscovered(app.id, run, branch);
    }

    if (imageRef) {
      if (sameTag(app.imageRef, imageRef) && !plan?.again) {
        const news =
          !!build.imageDigest && known?.imageDigest !== build.imageDigest;
        if (known && (news || ranAgain(run, known))) {
          await this.rows.complete(app.id, run, imageRef, build.imageDigest);
        }
        return;
      }

      const imageDigest = plan?.imageDigest ?? build.imageDigest;
      const { refusal } = await this.whyNotRelease(app, run, {
        ...build,
        imageDigest,
      });
      // Every tick meets the newest build again: it is news only once.
      if (refusal && known?.imageRef === imageRef) return;

      const buildId = await this.rows.complete(
        app.id,
        run,
        imageRef,
        imageDigest,
      );
      await this.recordImage(
        app.id,
        { imageRef, imageDigest },
        run,
        branch,
        false,
      );
      this.announceBuild(app.id, run, imageRef);
      if (refusal || !plan) return;
      this.logger.log(
        `[build-watch] live build success for ${app.name} (${app.id}), triggering deploy with ${imageRef}`,
      );
      await this.releaseBuild(app, run, { ...build, buildId }, plan);
    } else if (run.status === 'completed') {
      await this.rows.fail(
        app.id,
        run.conclusion === 'failure' || run.conclusion === 'cancelled'
          ? `GitHub Actions build ${run.conclusion}: ${run.url}`
          : `GitHub Actions build concluded as "${run.conclusion}": ${run.url}`,
        run,
      );
    }
  }

  /**
   * Reconcile a single application. Queries GitHub for the latest workflow
   * run state, then:
   *   - still running → enforce timeout, otherwise noop
   *   - success       → compute imageRef, idempotently trigger deploy
   *   - failure       → mark app FAILED with the GitHub URL
   *
   * Idempotency: queueing the release moves the app out of AWAITING_BUILD and
   * raises its generation in one write, and a release decided on an older
   * generation is decided again. This protects against:
   *   - webhook + poller racing on the same run
   *   - two concurrent watcher ticks on the same app
   *   - frontend poll landing mid-deploy
   */
  async reconcileBuildStatus(app: ApplicationEntity): Promise<void> {
    // Sanity guard — callers may pass a stale snapshot.
    if (app.status !== ApplicationStatus.AWAITING_BUILD) {
      return;
    }

    // Hard timeout: independent of GitHub's view, if we've been waiting too
    // long we bail out with a clean error instead of lingering forever.
    if (this.waitedLongerThan(app, BUILD_TIMEOUT_MS)) {
      // Its workflow did say it finished: GitHub is what has not answered.
      const unconfirmed = await this.rows.unconfirmedOf(app.id);
      const longest = UNCONFIRMED_HOURS * 60 * 60 * 1000;
      if (!unconfirmed || this.waitedLongerThan(app, longest)) {
        await this.markBuildFailed(
          app,
          unconfirmed
            ? `The build finished, but Flui could not confirm it within ${UNCONFIRMED_HOURS} hours. ${unconfirmed.errorMessage}`
            : `Build did not complete within ${BUILD_TIMEOUT_MS / 60000} minutes`,
        );
        return;
      }
    }

    const sourceConfig = app.sourceConfig as
      | { type?: string; repositoryId?: string; branch?: string }
      | undefined;
    const repositoryId = sourceConfig?.repositoryId;
    if (!repositoryId) {
      this.logger.warn(
        `[build-watch] App ${app.id} has no sourceConfig.repositoryId`,
      );
      return;
    }

    const repository = await this.repositoriesRepository.findOwnedById(
      repositoryId,
      app.userId,
    );
    if (!repository) {
      await this.markBuildFailed(
        app,
        `Linked repository ${repositoryId} was deleted before the build completed`,
      );
      return;
    }

    // Resolve the workflow run. If we already saved a runId, fetch it by id;
    // otherwise fall back to "latest run on branch" (covers the edge case
    // where the run was queued but not yet visible when we committed).
    let run: WorkflowRunStatus | null;
    const branch = sourceConfig?.branch || repository.defaultBranch || 'main';
    try {
      if (app.workflowRunId) {
        run = await this.githubWorkflowService.getWorkflowRunStatus(
          githubUserOf(app, repository),
          repository.owner,
          repository.repositoryName,
          app.workflowRunId,
        );
        this.logger.log(
          `[build-watch] app=${app.name} run=${app.workflowRunId} status=${run.status} conclusion=${run.conclusion ?? 'null'}`,
        );
      } else {
        const activeBuild = await this.rows.active(app.id);
        run = await this.githubWorkflowService.getLatestWorkflowRun(
          githubUserOf(app, repository),
          repository.owner,
          repository.repositoryName,
          branch,
          activeBuild?.commitSha,
          fluiWorkflowFileName(app.slug),
        );
        if (run?.runId) {
          this.logger.log(
            `[build-watch] app=${app.name} discovered run=${run.runId} status=${run.status} (no prior workflowRunId) — persisting`,
          );
          try {
            await this.applicationsRepository.update(app.id, {
              workflowRunId: run.runId,
              workflowRunUrl: run.url,
            });
          } catch (updateErr) {
            this.logger.error(
              `[build-watch] Failed to persist discovered runId for app ${app.id}: ${updateErr.message}`,
              updateErr.stack,
            );
          }
        } else {
          this.logger.warn(
            `[build-watch] app=${app.name} has no workflowRunId and getLatestWorkflowRun returned null on branch '${branch}' (${repository.owner}/${repository.repositoryName}). Next tick will retry.`,
          );
        }
      }
    } catch (err) {
      // Transient GitHub errors (rate limit, 5xx, network blip) are not
      // terminal — next tick will retry. Elevated to warn so we see them.
      this.logger.warn(
        `[build-watch] GitHub query failed for app ${app.id} (${app.name}): ${err.message}`,
      );
      return;
    }

    // Refresh the on-entity cache so GET /applications/:id reflects the
    // latest build state without requiring the frontend to hit the GitHub
    // API itself. This is the backbone of option C — one canonical endpoint.
    if (run) {
      try {
        await this.applicationsRepository.update(app.id, {
          lastBuildStatus: run.status,
          lastBuildConclusion: run.conclusion ?? null,
          // Keep URL fresh in case the first persist failed or the value rotated
          workflowRunUrl: run.url || app.workflowRunUrl,
        });
        await this.rows.sync(app.id, run);
      } catch (updateErr) {
        // A failure here typically means the new columns are missing from
        // the DB schema (backend not restarted after the migration). Log
        // loudly so it's not mistaken for a silent no-op.
        this.logger.error(
          `[build-watch] Failed to update build cache for app ${app.id}: ${updateErr.message}. ` +
            `If you see "column does not exist" errors, restart the API so TypeORM syncs the new schema.`,
          updateErr.stack,
        );
      }
    }

    if (run?.status !== 'completed') {
      // Build still in progress (or run not visible yet) — wait for the
      // next tick. Timeout check at the top of this method catches stalls.
      return;
    }

    if (run.conclusion === 'failure' || run.conclusion === 'cancelled') {
      await this.markBuildFailed(
        app,
        `GitHub Actions build ${run.conclusion}: ${run.url}`,
        run,
      );
      return;
    }

    if (run.conclusion !== 'success') {
      // 'skipped', 'neutral', 'timed_out', etc. — treat as failure for now.
      await this.markBuildFailed(
        app,
        `GitHub Actions build concluded as "${run.conclusion}": ${run.url}`,
        run,
      );
      return;
    }

    // Success path: compute deterministic imageRef and trigger the deploy.
    if (!run.headSha) {
      this.logger.warn(
        `[build-watch] Workflow ${run.runId} for app ${app.id} has no head_sha; skipping`,
      );
      return;
    }

    const shortSha = run.headSha.slice(0, 7);
    const imageRef = composeBuiltImageRef(app, repository, shortSha);

    this.logger.log(
      `[build-watch] Build success for app ${app.name} (${app.id}), triggering deploy with ${imageRef}`,
    );
    const asked = {
      branch,
      imageRef,
      reported: false,
      requested: true,
      imageDigest: await this.imageRegistryService.digestOfTag(app, imageRef),
    };
    const content = await this.content.of(app, asked);
    await this.inTurn(app.id, async (current) => {
      if (current.status !== ApplicationStatus.AWAITING_BUILD) return;
      this.announceBuild(app.id, run, imageRef);
      const { imageDigest } = content;
      const buildId = await this.rows.complete(
        app.id,
        run,
        imageRef,
        imageDigest,
      );
      await this.recordImage(
        app.id,
        { imageRef, imageDigest },
        run,
        branch,
        false,
      );
      await this.releaseBuild(
        current,
        run,
        { ...asked, buildId },
        { manifest: null, ...content },
      );
    });
  }

  /**
   * Reconciles a specific AppBuild row against GitHub Actions, regardless of
   * the parent app's status. Used by the manual refresh endpoint so the row
   * can transition past PENDING even when the app has already moved out of
   * AWAITING_BUILD (e.g. a previous deploy already settled).
   *
   * Only the build row is mutated. A new deploy is triggered only when the
   * app is still in AWAITING_BUILD AND the run concluded with success — that
   * preserves the existing watcher contract for the deploy side.
   */
  async reconcileBuildRow(build: AppBuildEntity): Promise<AppBuildEntity> {
    if (build.provider !== BuildProvider.GITHUB_ACTIONS) {
      return build;
    }
    if (!build.applicationId) {
      return build;
    }
    const terminal: AppBuildStatus[] = [
      AppBuildStatus.COMPLETED,
      AppBuildStatus.FAILED,
      AppBuildStatus.CANCELLED,
    ];
    if (terminal.includes(build.status)) {
      return build;
    }

    const app = await this.applicationsRepository.findById(build.applicationId);
    if (!app) return build;

    const sourceConfig = app.sourceConfig as
      | { type?: string; repositoryId?: string; branch?: string }
      | undefined;
    const repositoryId = sourceConfig?.repositoryId;
    if (!repositoryId) return build;

    const repository = await this.repositoriesRepository.findOwnedById(
      repositoryId,
      app.userId,
    );
    if (!repository) return build;

    const branch =
      build.branch ||
      sourceConfig?.branch ||
      repository.defaultBranch ||
      'main';

    let run: WorkflowRunStatus | null = null;
    try {
      if (build.externalRunId) {
        run = await this.githubWorkflowService.getWorkflowRunStatus(
          githubUserOf(app, repository),
          repository.owner,
          repository.repositoryName,
          build.externalRunId,
        );
      } else {
        run = await this.githubWorkflowService.getLatestWorkflowRun(
          githubUserOf(app, repository),
          repository.owner,
          repository.repositoryName,
          branch,
          build.commitSha,
          fluiWorkflowFileName(app.slug),
        );
      }
    } catch (err) {
      this.logger.warn(
        `[refresh] GitHub query failed for build ${build.id}: ${err.message}`,
      );
      return build;
    }

    if (!run) return build;

    await this.rows.sync(app.id, run);

    if (run.status !== 'completed') {
      const refreshed = await this.appBuildRepository.findOne({
        where: { id: build.id },
      });
      return refreshed ?? build;
    }

    if (run.conclusion === 'success' && run.headSha) {
      const shortSha = run.headSha.slice(0, 7);
      const imageRef = composeBuiltImageRef(app, repository, shortSha);
      await this.rows.complete(app.id, run, imageRef);

      if (app.status === ApplicationStatus.AWAITING_BUILD) {
        try {
          await this.reconcileBuildStatus(app);
        } catch (err) {
          this.logger.warn(
            `[refresh] Inline reconcile failed for app ${app.id}: ${err.message}`,
          );
        }
      }
    } else {
      const reason =
        run.conclusion === 'failure' || run.conclusion === 'cancelled'
          ? `GitHub Actions build ${run.conclusion}: ${run.url}`
          : `GitHub Actions build concluded as "${run.conclusion}": ${run.url}`;
      await this.rows.fail(app.id, reason, run);
    }

    const refreshed = await this.appBuildRepository.findOne({
      where: { id: build.id },
    });
    return refreshed ?? build;
  }

  private waitedLongerThan(app: ApplicationEntity, ms: number): boolean {
    if (!app.buildStartedAt) return false;
    return Date.now() - app.buildStartedAt.getTime() > ms;
  }

  private async markBuildFailed(
    app: ApplicationEntity,
    reason: string,
    run?: WorkflowRunStatus,
  ): Promise<void> {
    await this.inTurn(app.id, async (current) => {
      // Released, or stopped being waited for, while this was being decided.
      if (current.status !== ApplicationStatus.AWAITING_BUILD) return;
      await this.writeBuildFailed(current, reason);
      await this.rows.fail(app.id, reason, run);
      this.announceFailedBuild(app.id, reason, run);
    });
  }

  /**
   * A build somebody asked for ended badly. `failed` is what whoever waits for
   * it watches for (`flui deploy` exits on it); an application that was already
   * live goes back to what the cluster says at the next reconciliation.
   */
  private async writeBuildFailed(
    app: ApplicationEntity,
    reason: string,
  ): Promise<void> {
    this.logger.warn(
      `[build-watch] Build of ${app.name} (${app.id}) failed: ${reason}`,
    );
    await this.applicationsRepository.updateUnlessDeleting(app.id, {
      status: ApplicationStatus.FAILED,
      reconciliationError: reason,
    });
  }
}
