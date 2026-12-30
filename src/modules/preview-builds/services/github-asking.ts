import { HttpException } from '@nestjs/common';
import {
  GithubUnansweredError,
  LinkedRepository,
} from '../../applications/utils/reported-runs';
import { GitHubTokenResolverService } from '../../repositories/services/github-token-resolver.service';
import { githubFailure } from '../../repositories/utils/github-failure';
import { repositoryChanged } from '../preview-errors';

/** A repository, and the account Flui reads it with. */
export interface PreviewRepository
  extends Pick<
    LinkedRepository,
    'repositoryFullName' | 'owner' | 'repositoryName'
  > {
  userId: string;
  /** The one it has to be, once previews are set up. Another one by the same name is refused. */
  githubId?: string;
}

/** What GitHub says a repository is now. */
export interface RepositoryIdentity {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
}

export type Octokit = Awaited<
  ReturnType<GitHubTokenResolverService['getOctokit']>
>;
export type Place = { owner: string; repo: string };

/** How many GitHub gives at a time. */
export const PAGE = 100;

export async function identityOf(
  github: Octokit,
  place: Place,
): Promise<RepositoryIdentity> {
  const { data } = await github.repos.get(place);
  return {
    id: String(data.id),
    owner: data.owner.login,
    name: data.name,
    fullName: data.full_name,
    defaultBranch: data.default_branch,
  };
}

/**
 * Where the repository is now. One that was given another name is followed;
 * under another account the images and the login are no longer good, and
 * another repository by the old name is not the one that was chosen.
 */
async function placeOf(
  github: Octokit,
  { owner, repositoryName, repositoryFullName, githubId }: PreviewRepository,
): Promise<Place> {
  const place = { owner, repo: repositoryName };
  if (!githubId) return place;
  const now = await identityOf(github, place);
  if (now.id !== githubId) {
    throw repositoryChanged(
      repositoryFullName,
      'another repository has that name now.',
    );
  }
  if (now.owner.toLowerCase() !== owner.toLowerCase()) {
    throw repositoryChanged(
      repositoryFullName,
      `it was moved to ${now.fullName}.`,
    );
  }
  return { owner: now.owner, repo: now.name };
}

/** Being without the permission is an answer; being told to wait is not. */
export function write<T>(
  tokens: GitHubTokenResolverService,
  repository: PreviewRepository,
  change: (github: Octokit, place: Place) => Promise<T>,
): Promise<T | 'refused'> {
  return ask(tokens, repository, async (github, place) => {
    try {
      return await change(github, place);
    } catch (error) {
      const { status } = error as { status?: number };
      const { waitUntil } = githubFailure(error, repository.repositoryFullName);
      if (status === 403 && !waitUntil) return 'refused';
      throw error;
    }
  });
}

export async function askOrNull<T>(
  tokens: GitHubTokenResolverService,
  repository: PreviewRepository,
  question: (github: Octokit, place: Place) => Promise<T>,
): Promise<T | null> {
  return ask(tokens, repository, async (github, place) => {
    try {
      return await question(github, place);
    } catch (error) {
      const { status } = error as { status?: number };
      if (status !== 404 && status !== 422) throw error;
      // GitHub says the same of a repository it no longer shows us.
      await github.repos.get(place);
      return null;
    }
  });
}

export async function ask<T>(
  tokens: GitHubTokenResolverService,
  repository: PreviewRepository,
  question: (github: Octokit, place: Place) => Promise<T>,
): Promise<T> {
  try {
    const github = await tokens.getOctokit(repository.userId, repository.owner);
    return await question(github, await placeOf(github, repository));
  } catch (error) {
    if (error instanceof HttpException) throw error;
    throw new GithubUnansweredError(
      githubFailure(error, repository.repositoryFullName).reason,
    );
  }
}

/** One page after the other, up to about `most`. */
export async function pages<T>(
  most: number,
  read: (page: number) => Promise<T[]>,
): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; ; page++) {
    const found = await read(page);
    all.push(...found);
    if (found.length < PAGE || all.length >= most) return all;
  }
}
