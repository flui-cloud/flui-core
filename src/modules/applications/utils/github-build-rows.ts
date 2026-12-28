import { IsNull, Not, Repository } from 'typeorm';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { BuildProvider } from '../../app-builds/enums/build-provider.enum';
import { ApplicationStatus } from '../enums/application-status.enum';
import { WorkflowRunStatus } from '../../repositories/services/github-workflow.service';

const FINISHED = [
  AppBuildStatus.COMPLETED,
  AppBuildStatus.FAILED,
  AppBuildStatus.CANCELLED,
];

const provider = BuildProvider.GITHUB_ACTIONS;

/** Past this, a build GitHub never confirmed is given up. */
export const UNCONFIRMED_HOURS = 24;
const UNCONFIRMED_PER_OWNER = 5;
const UNCONFIRMED_PER_TICK = 40;

/** What a workflow says about the build it just finished. */
export interface ReportedBuild {
  /** Absent when Flui itself comes back to a build it only recorded. */
  outcome?: 'success' | 'failed';
  commitSha: string;
  branch: string;
  imageRef?: string | null;
  imageDigest?: string | null;
  runId?: string | null;
  refType?: 'branch' | 'tag' | null;
}

/** The `app_builds` rows of builds GitHub runs. */
export class GithubBuildRows {
  constructor(private readonly builds: Repository<AppBuildEntity>) {}

  /**
   * The row of this run when there is one, otherwise the build still in
   * progress. Null for applications set up before builds were recorded.
   */
  async active(
    applicationId: string,
    runId?: string,
  ): Promise<AppBuildEntity | null> {
    if (runId) {
      const byRun = await this.builds.findOne({
        where: { applicationId, provider, externalRunId: runId },
        order: { createdAt: 'DESC' },
      });
      if (byRun) return byRun;
    }
    return this.builds
      .createQueryBuilder('b')
      .where('b.applicationId = :applicationId', { applicationId })
      .andWhere('b.provider = :provider', { provider })
      .andWhere('b.status NOT IN (:...finished)', { finished: FINISHED })
      .orderBy('b.createdAt', 'DESC')
      .getOne();
  }

  /** The row of this very run, or the one recorded for its commit before the run was known. */
  async ofRun(
    applicationId: string,
    run: { runId?: string | null; headSha: string },
  ): Promise<AppBuildEntity | null> {
    const byRun = run.runId
      ? await this.builds.findOne({
          where: { applicationId, provider, externalRunId: run.runId },
          order: { createdAt: 'DESC' },
        })
      : null;
    if (byRun || !run.headSha) return byRun;
    return this.builds.findOne({
      where: {
        applicationId,
        provider,
        commitSha: run.headSha,
        externalRunId: IsNull(),
        status: Not(AppBuildStatus.CANCELLED),
      },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * The most recent successful build of the branch other than this run. Builds
   * of tags and pull requests do not stand for the branch.
   */
  async newestAccepted(
    applicationId: string,
    branch: string,
    exceptRunId = '',
  ): Promise<AppBuildEntity | null> {
    return this.builds
      .createQueryBuilder('b')
      .where('b.applicationId = :applicationId', { applicationId })
      .andWhere('b.provider = :provider', { provider })
      .andWhere('b.status = :completed', {
        completed: AppBuildStatus.COMPLETED,
      })
      .andWhere('b.branch = :branch', { branch })
      .andWhere('b.externalRunId IS NOT NULL')
      .andWhere('b.externalRunId <> :exceptRunId', { exceptRunId })
      .andWhere(`(b.refType IS NULL OR b.refType <> 'tag')`)
      .andWhere(`(b.event IS NULL OR b.event NOT LIKE 'pull_request%')`)
      .orderBy('LENGTH(b.externalRunId)', 'DESC')
      .addOrderBy('b.externalRunId', 'DESC')
      .getOne();
  }

  /** The build an image came from, when one is on record. */
  async ofImage(
    applicationId: string,
    imageRef: string,
  ): Promise<AppBuildEntity | null> {
    return this.builds.findOne({
      where: { applicationId, imageRef, status: AppBuildStatus.COMPLETED },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Builds somebody reported and GitHub has not confirmed, that it is time to
   * ask about again: the longer one has waited, the more rarely. A few for each
   * owner, least recently asked first, so that one whose connection no longer
   * works does not keep the others waiting.
   */
  async due(): Promise<AppBuildEntity[]> {
    return this.builds
      .createQueryBuilder('b')
      .where(
        `b.id IN (SELECT turn.id FROM (
          SELECT w.id, ROW_NUMBER() OVER (
              PARTITION BY a."userId" ORDER BY w."updatedAt") AS place
            FROM app_builds w
            JOIN applications a ON a.id = w."applicationId"
            WHERE w.provider = :provider
              AND w.event IS NULL
              AND w."errorMessage" IS NOT NULL
              AND w.status NOT IN (:...finished)
              AND w."createdAt" > now() - make_interval(hours => :hours)
              AND w."updatedAt" < now() - LEAST(GREATEST(
                (now() - w."createdAt") / 4, interval '20 seconds'),
                interval '1 hour')
              AND a."deletedAt" IS NULL
              AND a.status <> :awaiting
          ) turn WHERE turn.place <= :share)`,
        {
          provider,
          finished: FINISHED,
          hours: UNCONFIRMED_HOURS,
          awaiting: ApplicationStatus.AWAITING_BUILD,
          share: UNCONFIRMED_PER_OWNER,
        },
      )
      .orderBy('b.updatedAt', 'ASC')
      .limit(UNCONFIRMED_PER_TICK)
      .getMany();
  }

  /** Remembers why GitHub did not confirm a build, and that it was asked just now. */
  async noteUnconfirmed(id: string, reason: string): Promise<void> {
    await this.builds.update(id, {
      errorMessage: reason,
      updatedAt: new Date(),
    });
  }

  /** The reported build an application waits for, while GitHub has not confirmed it. */
  async unconfirmedOf(applicationId: string): Promise<AppBuildEntity | null> {
    const build = await this.active(applicationId);
    return build?.errorMessage && !build.event ? build : null;
  }

  /** Closes the builds GitHub never confirmed, each with the last reason it gave. */
  async closeUnconfirmed(): Promise<void> {
    await this.builds
      .createQueryBuilder()
      .update()
      .set({
        status: AppBuildStatus.FAILED,
        completedAt: () => 'now()',
        errorMessage: () => `:never || "errorMessage"`,
      })
      .where('provider = :provider', { provider })
      .andWhere('event IS NULL')
      .andWhere('"errorMessage" IS NOT NULL')
      .andWhere('status NOT IN (:...finished)', { finished: FINISHED })
      .andWhere('"createdAt" <= now() - make_interval(hours => :hours)', {
        hours: UNCONFIRMED_HOURS,
        never: `GitHub did not confirm this build within ${UNCONFIRMED_HOURS} hours, so it was not released. `,
      })
      .execute();
  }

  async recordUnconfirmed(
    applicationId: string,
    build: ReportedBuild,
    reason: string,
  ): Promise<void> {
    const facts = {
      externalRunId: build.runId ?? undefined,
      refType: build.refType ?? null,
      imageRef: build.imageRef ?? undefined,
      imageDigest: build.imageDigest ?? null,
      errorMessage: reason,
    };
    const known = await this.ofRun(applicationId, {
      runId: build.runId,
      headSha: build.commitSha,
    });
    if (known) {
      if (!FINISHED.includes(known.status)) {
        await this.builds.update(known.id, { ...facts, updatedAt: new Date() });
      }
      return;
    }
    await this.builds.save(
      this.builds.create({
        ...facts,
        applicationId,
        provider,
        branch: build.branch,
        commitSha: build.commitSha,
        status: AppBuildStatus.PENDING,
        startedAt: new Date(),
      }),
    );
  }

  async recordConfirmed(
    applicationId: string,
    run: WorkflowRunStatus,
    build: ReportedBuild,
  ): Promise<string> {
    const known = await this.ofRun(applicationId, run);
    const failed = build.outcome === 'failed';
    const facts: Partial<AppBuildEntity> = {
      ...runFacts(run),
      ...(build.refType ? { refType: build.refType } : {}),
      ...(build.imageRef ? { imageRef: build.imageRef } : {}),
      ...(build.imageDigest ? { imageDigest: build.imageDigest } : {}),
      branch: build.branch,
      commitSha: run.headSha,
      externalRunId: run.runId,
      externalUrl: run.url,
      status: failed ? AppBuildStatus.FAILED : AppBuildStatus.COMPLETED,
      errorMessage: failed ? `The build did not succeed: ${run.url}` : null,
      startedAt: run.runStartedAt ?? known?.startedAt ?? new Date(),
      completedAt: run.updatedAt ?? new Date(),
    };
    if (known) {
      await this.builds.update(known.id, facts);
      return known.id;
    }
    const saved = await this.builds.save(
      this.builds.create({ applicationId, provider, ...facts }),
    );
    return saved.id;
  }

  async recordDiscovered(
    applicationId: string,
    run: WorkflowRunStatus,
    branch: string,
  ): Promise<void> {
    await this.builds.save(
      this.builds.create({
        ...runFacts(run),
        refType: 'branch',
        applicationId,
        provider,
        branch,
        commitSha: run.headSha || undefined,
        externalRunId: run.runId,
        externalUrl: run.url,
        buildClusterId: null,
        k8sJobName: null,
        targetClusterId: null,
        gitUrl: null,
        suggestedName: null,
        status: statusOf(run),
        startedAt: run.runStartedAt ?? new Date(),
        completedAt:
          run.status === 'completed'
            ? (run.updatedAt ?? new Date())
            : undefined,
      }),
    );
  }

  async sync(applicationId: string, run: WorkflowRunStatus): Promise<void> {
    const build = await this.active(applicationId, run.runId);
    if (!build) return;

    const patch: Partial<AppBuildEntity> = {};
    if (run.runId && build.externalRunId !== run.runId) {
      patch.externalRunId = run.runId;
    }
    if (run.url && build.externalUrl !== run.url) {
      patch.externalUrl = run.url;
    }
    if (run.headSha && build.commitSha !== run.headSha) {
      patch.commitSha = run.headSha;
    }
    if (run.event && build.event !== run.event) {
      Object.assign(patch, runFacts(run));
    }
    if (
      run.status === 'in_progress' &&
      build.status === AppBuildStatus.PENDING
    ) {
      patch.status = AppBuildStatus.BUILDING;
    }
    if (
      run.runStartedAt &&
      build.startedAt?.getTime() !== run.runStartedAt.getTime()
    ) {
      patch.startedAt = run.runStartedAt;
    }
    if (Object.keys(patch).length > 0) {
      await this.builds.update(build.id, patch);
    }
  }

  async complete(
    applicationId: string,
    run: WorkflowRunStatus,
    imageRef: string,
    imageDigest?: string | null,
  ): Promise<string | null> {
    const build = await this.active(applicationId, run.runId);
    if (!build) return null;
    await this.builds.update(build.id, {
      ...runFacts(run),
      status: AppBuildStatus.COMPLETED,
      errorMessage: null,
      imageRef,
      ...(imageDigest ? { imageDigest } : {}),
      commitSha: run.headSha || build.commitSha,
      externalRunId: run.runId || build.externalRunId,
      externalUrl: run.url || build.externalUrl,
      startedAt: run.runStartedAt ?? build.startedAt,
      completedAt: run.updatedAt ?? new Date(),
    });
    return build.id;
  }

  async fail(
    applicationId: string,
    reason: string,
    run?: WorkflowRunStatus,
  ): Promise<void> {
    const build = await this.active(applicationId, run?.runId);
    if (!build) return;
    await this.builds.update(build.id, {
      ...(run ? runFacts(run) : {}),
      status: AppBuildStatus.FAILED,
      errorMessage: reason,
      externalRunId: run?.runId || build.externalRunId,
      externalUrl: run?.url || build.externalUrl,
      commitSha: run?.headSha || build.commitSha,
      startedAt: run?.runStartedAt ?? build.startedAt,
      completedAt: run?.updatedAt ?? new Date(),
    });
  }

  /** GitHub answered, and has no such build. */
  async reject(build: AppBuildEntity): Promise<void> {
    await this.builds.update(build.id, {
      status: AppBuildStatus.FAILED,
      errorMessage: 'GitHub has no build of this commit on this branch.',
      completedAt: new Date(),
    });
  }
}

function runFacts(
  run: WorkflowRunStatus,
): Pick<AppBuildEntity, 'runNumber' | 'event'> {
  return { runNumber: run.runNumber ?? null, event: run.event ?? null };
}

export function statusOf(run: WorkflowRunStatus): AppBuildStatus {
  if (run.status === 'completed') {
    return run.conclusion === 'success'
      ? AppBuildStatus.COMPLETED
      : AppBuildStatus.FAILED;
  }
  if (run.status === 'in_progress') return AppBuildStatus.BUILDING;
  return AppBuildStatus.PENDING;
}
