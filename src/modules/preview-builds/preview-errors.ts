import {
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { GithubUnansweredError } from '../applications/utils/reported-runs';

export const PREVIEW_NOT_BUILT_HERE_CODE = 'PREVIEW_NOT_BUILT_HERE';
export const PREVIEW_WORKFLOW_MISSING_CODE = 'PREVIEW_WORKFLOW_MISSING';
export const PREVIEW_VERSION_UNKNOWN_CODE = 'PREVIEW_VERSION_UNKNOWN';
export const PREVIEW_FORK_REFUSED_CODE = 'PREVIEW_FORK_REFUSED';
export const PREVIEW_REPOSITORY_CHANGED_CODE = 'PREVIEW_REPOSITORY_CHANGED';
export const PREVIEW_PULL_REQUEST_CLOSED_CODE = 'PREVIEW_PULL_REQUEST_CLOSED';
export const PREVIEW_GITHUB_SILENT_CODE = 'PREVIEW_GITHUB_SILENT';
export const PREVIEW_FORK_WAITING_CODE = 'PREVIEW_FORK_WAITING';
export const PREVIEW_FORK_NOT_BUILT_CODE = 'PREVIEW_FORK_NOT_BUILT';
export const PREVIEW_FORK_REGISTRY_CODE = 'PREVIEW_FORK_REGISTRY';

const conflict = (code: string, message: string) =>
  new ConflictException({ statusCode: 409, code, message });

export const notBuiltHere = (name: string, why: string) =>
  conflict(
    PREVIEW_NOT_BUILT_HERE_CODE,
    `${name} cannot have preview builds: ${why}`,
  );

export const workflowMissing = (name: string, why: string) =>
  conflict(
    PREVIEW_WORKFLOW_MISSING_CODE,
    `Previews of ${name} cannot be built yet: ${why}`,
  );

export const versionUnknown = (message: string) =>
  new NotFoundException({
    statusCode: 404,
    code: PREVIEW_VERSION_UNKNOWN_CODE,
    message,
  });

export const repositoryChanged = (fullName: string, why: string) =>
  conflict(
    PREVIEW_REPOSITORY_CHANGED_CODE,
    `${fullName} is no longer the repository previews were set up in: ${why} Flui builds nothing from it. Remove the previews of the application and set them up again.`,
  );

export const forkRefused = (number: number) =>
  conflict(
    PREVIEW_FORK_REFUSED_CODE,
    `Pull request #${number} comes from another repository. Its code only runs in the instance of that pull request, on a cluster apart, once an administrator of Flui allows it for this stack.`,
  );

/** It passes by itself, once GitHub or somebody there did their part. */
export const forkWaiting = (why: string) =>
  conflict(PREVIEW_FORK_WAITING_CODE, why);

export const forkNotBuilt = (why: string) =>
  conflict(PREVIEW_FORK_NOT_BUILT_CODE, why);

export const forkRegistry = (name: string) =>
  conflict(
    PREVIEW_FORK_REGISTRY_CODE,
    `The images of ${name} are kept on GitHub, and what downloads them on a cluster opens more than the previews. Pull requests of other repositories need the registry of Flui: turn it on, then set the previews of ${name} up again.`,
  );

export const pullRequestClosed = (number: number) =>
  conflict(
    PREVIEW_PULL_REQUEST_CLOSED_CODE,
    `Pull request #${number} is closed. Reopen it on GitHub first, or choose a branch or a commit.`,
  );

/** For somebody who is waiting for the answer: GitHub not answering is no fault of theirs, nor of Flui. */
export function orGithubSilent(error: unknown): never {
  if (!(error instanceof GithubUnansweredError)) throw error;
  throw new ServiceUnavailableException({
    statusCode: 503,
    code: PREVIEW_GITHUB_SILENT_CODE,
    message: `${error.message} Nothing was changed because of it: try again in a few minutes.`,
  });
}
