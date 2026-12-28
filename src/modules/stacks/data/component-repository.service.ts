import { Injectable } from '@nestjs/common';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import type { GitBuildSourceConfig } from '../../applications/interfaces/source-config.interface';
import {
  MAX_DEPTH,
  MAX_MANIFESTS,
  foundManifest,
  manifestPaths,
  ownManifest,
} from '../../applications/utils/own-manifest.util';
import { GitHubTokenResolverService } from '../../repositories/services/github-token-resolver.service';
import type { ChosenVersion } from '../core/copy-versions.core';
import { fullNameOfClone } from '../core/stack-manifest.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../core/stack-snapshot.core';
import { CannotGoOnError } from '../executor/executor-errors';
import { StackCopyReader } from '../services/stack-copy-reader.service';
import type { RepositoryAt, StepPlan } from './instance-data.core';
import { statusOf } from './instance-jobs.service';

const COMMIT = /^[0-9a-f]{7,40}$/i;

type Octokit = Awaited<ReturnType<GitHubTokenResolverService['getOctokit']>>;

/**
 * What the repository of a component says at the commit its image was built
 * from. A repository that does not answer is an error, never an empty answer:
 * taken for "no steps", it would start a version on data nobody prepared.
 */
@Injectable()
export class ComponentRepositoryService {
  constructor(
    private readonly tokens: GitHubTokenResolverService,
    private readonly reader: StackCopyReader,
  ) {}

  async planOf(
    app: ApplicationEntity,
    component: SnapshotComponent,
    version: ChosenVersion,
    snapshot: StackSnapshot,
  ): Promise<StepPlan> {
    const { digest } = version.image;
    const none = (note?: string): StepPlan => ({
      digest,
      steps: [],
      ...(note ? { note: `"${component.label}": ${note}` } : {}),
    });
    if (app.sourceType !== ApplicationSourceType.GIT_BUILD) return none();
    const config = app.sourceConfig as GitBuildSourceConfig;
    const fullName = fullNameOfClone(config.gitUrl);
    if (!fullName) {
      return none(
        'its repository is not on GitHub, so the steps of its flui.yaml were not read and none was run.',
      );
    }
    const asked = await this.commitOf(component, version, snapshot);
    if (!asked) {
      return none(
        'the commit its image was built from is not known, so the steps of its flui.yaml were not read and none was run.',
      );
    }
    const [owner, repo] = fullName.split('/');
    const octokit = await this.tokens.getOctokit(app.userId, owner);
    const { commit, paths, partly } = await this.found(
      `commit ${asked.slice(0, 7)} of ${fullName}`,
      component,
      () => this.treeOf(octokit, owner, repo, asked, config.subPath ?? ''),
    );
    const source: RepositoryAt = { owner, repo, commit };
    const manifests = (
      await Promise.all(
        paths.map(async (path) =>
          foundManifest(path, String(await read(octokit, source, path))),
        ),
      )
    ).filter((m) => m.application);
    const own = ownManifest(manifests, component.title, config.subPath, partly);
    if (own?.problem) {
      throw new CannotGoOnError(
        `Its ${own.path} is not valid at this commit: ${own.problem}`,
        component.label,
      );
    }
    if (own) return { digest, steps: own.manifest.init ?? [], source };
    if (partly) {
      return none(
        `its flui.yaml is not among the files Flui looks through in its repository (${MAX_MANIFESTS} of them, ${MAX_DEPTH} levels down), so no step was run.`,
      );
    }
    return manifests.length
      ? none(
          'none of the flui.yaml files of its repository is its own at this commit, so no step was run.',
        )
      : none();
  }

  async file(
    app: ApplicationEntity,
    { source }: StepPlan,
    path: string,
    component: SnapshotComponent,
  ): Promise<Buffer> {
    const octokit = await this.tokens.getOctokit(app.userId, source.owner);
    const content = await this.found(path, component, () =>
      read(octokit, source, path),
    );
    if (!content) {
      throw new CannotGoOnError(
        `${path} is too big for a step, or is not a file. The most is 900 KB: compress sample data with gzip, or load it with a command of the application.`,
        component.label,
      );
    }
    return content;
  }

  private async commitOf(
    { applicationId, image }: SnapshotComponent,
    version: ChosenVersion,
    snapshot: StackSnapshot,
  ): Promise<string | null> {
    const { digest } = version.image;
    if (version.commit) return version.commit;
    const build = (await this.reader.builds(snapshot)).find(
      (b) => b.applicationId === applicationId && b.imageDigest === digest,
    );
    const sha =
      build?.commitSha ??
      (image.digest === digest ? image.commitSha : null) ??
      (version.from === 'commit' ? version.ref : null);
    return sha && COMMIT.test(sha) ? sha : null;
  }

  private async treeOf(
    octokit: Octokit,
    owner: string,
    repo: string,
    ref: string,
    ownFolder: string,
  ): Promise<{ commit: string; paths: string[]; partly: boolean }> {
    const { data } = await octokit.repos.getCommit({ owner, repo, ref });
    const { data: tree } = await octokit.git.getTree({
      owner,
      repo,
      tree_sha: data.commit.tree.sha,
      recursive: '1',
    });
    const { paths, partly } = manifestPaths(tree, ownFolder);
    return { commit: data.sha, paths, partly };
  }

  private async found<T>(
    what: string,
    { label }: SnapshotComponent,
    look: () => Promise<T>,
  ): Promise<T> {
    try {
      return await look();
    } catch (error) {
      if (statusOf(error) !== 404 && statusOf(error) !== 422) throw error;
      throw new CannotGoOnError(
        `${what} was not found, or Flui may not read it. Its steps cannot be run.`,
        label,
      );
    }
  }
}

async function read(
  octokit: Octokit,
  { owner, repo, commit }: RepositoryAt,
  path: string,
): Promise<Buffer | null> {
  const { data } = await octokit.repos.getContent({
    owner,
    repo,
    path,
    ref: commit,
  });
  const file = data as { encoding?: string; content?: string };
  // Past one megabyte the content is left out.
  return file.encoding === 'base64' && file.content
    ? Buffer.from(file.content, 'base64')
    : null;
}
