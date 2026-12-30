import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { BuildProvider } from '../../app-builds/enums/build-provider.enum';
import { AppBuildService } from '../../app-builds/services/app-build.service';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { githubUserOf } from '../../applications/utils/reported-runs';
import { RepositoriesRepository } from '../../repositories/repositories/repositories.repository';
import { GitHubWorkflowService } from '../../repositories/services/github-workflow.service';
import { TroubleError } from '../executor/executor-errors';
import { plainly } from '../plain-reason';
import { Remain, RemovalScope, nameOf } from './removal-scope';

const OVER = [
  AppBuildStatus.COMPLETED,
  AppBuildStatus.FAILED,
  AppBuildStatus.CANCELLED,
];
/** GitHub ends a job of its own after six hours: a run nobody can ask about is over by then. */
const OVER_BY_NOW_MS = 24 * 3_600_000;

/** Stops the builds an instance has under way. Releases are refused once an application is leaving. */
@Injectable()
export class InstanceBuildsRemoval {
  private readonly logger = new Logger(InstanceBuildsRemoval.name);

  constructor(
    @InjectRepository(AppBuildEntity)
    private readonly builds: Repository<AppBuildEntity>,
    private readonly buildService: AppBuildService,
    private readonly repositories: RepositoriesRepository,
    private readonly github: GitHubWorkflowService,
  ) {}

  async clear({ applications }: RemovalScope): Promise<Remain[]> {
    if (!applications.length) return [];
    const ids = applications.map((app) => app.id);
    const left: Remain[] = [];
    for (const build of await this.builds.find({
      where: { applicationId: In(ids), status: Not(In(OVER)) },
    })) {
      const app = applications.find((a) => a.id === build.applicationId)!;
      const problem = await this.stop(build, app, ids).catch((error) =>
        plainly(this.logger, `Build ${build.id} not stopped`, error),
      );
      if (!problem) continue;
      if (Date.now() - build.createdAt.getTime() >= OVER_BY_NOW_MS) {
        await this.close(build);
        continue;
      }
      left.push({
        kind: 'build',
        name: nameOf(app),
        where: build.externalUrl ?? undefined,
        reason: problem,
      });
    }
    return left;
  }

  /** Null once it is not running any more. */
  private async stop(
    build: AppBuildEntity,
    app: ApplicationEntity,
    ownApplications: string[],
  ): Promise<string | null> {
    if (build.provider !== BuildProvider.GITHUB_ACTIONS) {
      await this.buildService.cancelBuild(build.id);
      return null;
    }
    const { externalRunId } = build;
    // Never told which run it is: what it reports later finds no application.
    if (externalRunId) {
      const others = await this.builds.count({
        where: {
          externalRunId,
          provider: build.provider,
          applicationId: Not(In(ownApplications)),
        },
      });
      // One run can build several applications of a repository, permanent ones too.
      if (!others && (await this.stillRuns(app, externalRunId))) {
        return 'It was asked to stop and is still running.';
      }
    }
    await this.close(build);
    return null;
  }

  private async stillRuns(
    app: ApplicationEntity,
    runId: string,
  ): Promise<boolean> {
    const source = app.sourceConfig as { repositoryId?: string } | undefined;
    const repository =
      source?.repositoryId &&
      (await this.repositories.findOwnedById(source.repositoryId, app.userId));
    if (!repository) {
      throw new TroubleError(
        'Its repository is no longer connected, so it could not be stopped.',
      );
    }
    const run = [
      githubUserOf(app, repository),
      repository.owner,
      repository.repositoryName,
      runId,
    ] as const;
    await this.github.cancelWorkflowRun(...run);
    return (
      (await this.github.getWorkflowRunStatus(...run)).status !== 'completed'
    );
  }

  private async close({ id }: AppBuildEntity): Promise<void> {
    await this.builds.update(
      { id, status: Not(In(OVER)) },
      {
        status: AppBuildStatus.CANCELLED,
        errorMessage: 'Its temporary instance was removed.',
        completedAt: new Date(),
      },
    );
  }
}
