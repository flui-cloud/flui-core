import {
  GitHubWorkflowService,
  WorkflowRunStatus,
  fluiWorkflowFileName,
} from '../../repositories/services/github-workflow.service';
import {
  githubFailure,
  waitReason,
} from '../../repositories/utils/github-failure';
import { ApplicationEntity } from '../entities/application.entity';
import { ReportedBuild } from './github-build-rows';

export const STILL_RUNNING = 'GitHub says this build has not finished yet.';
export const NOT_LISTED = 'GitHub does not list this build yet.';
export const NOT_CONNECTED =
  'The repository of this application is no longer connected to Flui, so its builds cannot be checked. Connect it again.';

/**
 * GitHub could not say whether a build happened, which is not the same as
 * saying it did not. The message is what the owner of the application reads.
 */
export class GithubUnansweredError extends Error {}

export interface LinkedRepository {
  userId: string;
  repositoryFullName: string;
  owner: string;
  repositoryName: string;
  defaultBranch?: string | null;
}

/** An application installed before Flui had accounts belongs to nobody; its repository still belongs to whoever connected it. */
export function githubUserOf(
  app: Pick<ApplicationEntity, 'userId'>,
  repository: Pick<LinkedRepository, 'userId'>,
): string {
  return app.userId ?? repository.userId;
}

/** Asks GitHub for the runs behind reported builds, and leaves alone an account it asked to wait. */
export class ReportedRuns {
  /** Known to this copy of the API only: another one finds out by asking once. */
  private readonly pausedUntil = new Map<string, number>();

  constructor(private readonly github: GitHubWorkflowService) {}

  async find(
    app: ApplicationEntity,
    repository: LinkedRepository,
    report: ReportedBuild,
  ): Promise<WorkflowRunStatus | null> {
    const user = githubUserOf(app, repository);
    const account = `${user}/${repository.owner}`;
    const until = this.pausedUntil.get(account) ?? 0;
    if (until > Date.now()) throw new GithubUnansweredError(waitReason(until));
    this.pausedUntil.delete(account);
    try {
      return await this.github.findReportedRun(
        user,
        repository.owner,
        repository.repositoryName,
        {
          runId: report.runId ?? undefined,
          commitSha: report.commitSha,
          branch: report.branch,
          workflowFileName: fluiWorkflowFileName(app.slug),
        },
      );
    } catch (err) {
      const failure = githubFailure(err, repository.repositoryFullName);
      if (failure.waitUntil) this.pausedUntil.set(account, failure.waitUntil);
      throw new GithubUnansweredError(failure.reason);
    }
  }
}
