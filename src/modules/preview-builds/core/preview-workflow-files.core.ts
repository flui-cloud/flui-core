import { previewSecretNames } from '../../flui-registry/registry-image';
import type { PreviewWorkflowEntity } from '../entities/preview-workflow.entity';
import type {
  PreviewRepository,
  RepositoryIdentity,
} from '../services/github-asking';
import {
  PROPOSAL_BRANCHES,
  previewKeySecretName,
} from './preview-workflow.core';

export const PROPOSAL = {
  branch: PROPOSAL_BRANCHES.add,
  title: 'Add the Flui preview workflow',
  body:
    'Flui opened this instead of pushing to your branch.\n\n' +
    'It adds a second build workflow, used only for temporary copies of this application. Its images go to a package of their own and it never releases anything.\n\n' +
    '**The builds use your Actions minutes.** Close this pull request and nothing happens.',
};

export const REMOVAL = {
  branch: PROPOSAL_BRANCHES.remove,
  title: 'Remove the Flui preview workflow',
  body:
    'Flui opened this instead of pushing to your branch.\n\n' +
    'It takes away the workflow that builds temporary copies of this application. The releases are not touched. Merge it, then remove the previews in Flui once more to delete their secrets too.',
};

export const FORKS_PROPOSAL = {
  branch: PROPOSAL_BRANCHES.add,
  title: 'Add the Flui preview workflow for forks',
  body:
    'Flui opened this instead of pushing to your branch.\n\n' +
    'It builds the pull requests that come from other repositories, asking GitHub for a token that only reads and using no secret. In a private repository, leave off the settings of GitHub that send secrets or write tokens to the workflows of forks: they would undo this. A second job, which runs only from this branch, publishes the image without running it.\n\n' +
    '**The builds use your Actions minutes.** Close this pull request and nothing happens.',
};

export const pathOf = (file: string) => `.github/workflows/${file}`;

export function secretsOf({
  slug,
  registryHost,
}: Pick<PreviewWorkflowEntity, 'slug' | 'registryHost'>): string[] {
  const { username, password } = previewSecretNames(slug);
  return [
    previewKeySecretName(slug),
    ...(registryHost ? [username, password] : []),
  ];
}

/** The one previews were set up in, if they were, and still where it was connected. */
export function sameRepository(
  known: PreviewWorkflowEntity | null,
  connected: PreviewRepository,
  now: RepositoryIdentity,
): boolean {
  return (
    (!known || known.githubRepositoryId === now.id) &&
    connected.owner.toLowerCase() === now.owner.toLowerCase()
  );
}
