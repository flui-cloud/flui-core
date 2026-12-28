import { fluiImageName } from '../../flui-registry/registry-image';
import type { ApplicationEntity } from '../entities/application.entity';
import type { GitBuildSourceConfig } from '../interfaces/source-config.interface';
/**
 * Single source of truth for composing GHCR image references. Monorepo apps push
 * to `ghcr.io/{owner}/{repo}/{subPath}:{tag}`; single-app repos to
 * `ghcr.io/{owner}/{repo}:{tag}`. Every caller MUST go through here so no path
 * can silently drop the subPath and roll out a nonexistent `{repo}:{tag}`.
 */
export function composeGhcrImageRef(opts: {
  owner: string;
  repoName: string;
  tag: string;
  subPath?: string | null;
}): string {
  const owner = opts.owner.toLowerCase();
  const repo = opts.repoName.toLowerCase();
  const sub = opts.subPath ? `/${opts.subPath.toLowerCase()}` : '';
  return `ghcr.io/${owner}/${repo}${sub}:${opts.tag}`;
}

/**
 * Repair a monorepo ref that dropped its subPath: a bare
 * `ghcr.io/{owner}/{repo}:{tag}` never exists (the package is `{repo}/{subPath}`)
 * and would ImagePullBackOff. No-op when there's no subPath, it's already
 * present, or the ref isn't GHCR.
 */
export function normalizeMonorepoImageRef(
  imageRef: string,
  subPath?: string | null,
): string {
  if (!imageRef || !subPath) return imageRef;
  // Matches only a bare ref (no path segment after `{repo}`); one that already
  // has `/subPath` fails the `[^/@:]+` stop. Group 2 is `:tag` or `@digest`.
  const bare = /^(ghcr\.io\/[^/]+\/[^/@:]+)([:@].+)$/i.exec(imageRef);
  if (!bare) return imageRef;
  return `${bare[1].toLowerCase()}/${subPath.toLowerCase()}${bare[2]}`;
}

/**
 * The image to record for a finished build: the one its workflow reported when
 * it is of the application's own package, the one Flui composes otherwise. A
 * build of a branch is tagged with its commit; a build of a tag carries a
 * version instead. An application stored before its monorepo path was recorded
 * composes a shorter name than its workflow pushes to, so a longer one passes
 * when there is no path to compare it with.
 */
export function imageOfBuild(opts: {
  reported?: string | null;
  composed: string;
  subPath?: string | null;
  fromTag: boolean;
}): string {
  const reported = /^([^@]+):([\w][\w.-]*)$/.exec(opts.reported ?? '');
  if (!reported) return opts.composed;
  const [, name, tag] = reported;
  const at = opts.composed.lastIndexOf(':');
  const ownName = opts.composed.slice(0, at);
  const lower = name.toLowerCase();
  const ownPackage =
    lower === ownName ||
    (!opts.subPath &&
      ownName.startsWith('ghcr.io/') &&
      lower.startsWith(`${ownName}/`));
  if (!ownPackage) return opts.composed;
  if (!opts.fromTag && tag !== opts.composed.slice(at + 1)) {
    return opts.composed;
  }
  return `${lower}:${tag}`;
}

/**
 * Compose the rollout imageRef for a completed build. Mirrors the build path:
 * on the instance's own registry every application has one repository,
 * `{host}/apps/{appId}:{sha}`; on GHCR monorepo apps push to `ghcr.io/{owner}/{repo}/{subPath}:{sha}`, single-app
 * repos to `ghcr.io/{owner}/{repo}:{sha}`. Reading subPath from sourceConfig
 * keeps the watcher in sync with what the generated workflow actually pushed —
 * without it the watcher rolls a non-existent `{repo}:{sha}` → ImagePullBackOff.
 */
export function composeBuiltImageRef(
  app: Pick<ApplicationEntity, 'id' | 'imageRegistryHost' | 'sourceConfig'>,
  repository: { owner: string; repositoryName: string },
  shortSha: string,
): string {
  if (app.imageRegistryHost) {
    return `${fluiImageName(app.imageRegistryHost, app.id)}:${shortSha}`;
  }
  const cfg = app.sourceConfig as GitBuildSourceConfig | undefined;
  return composeGhcrImageRef({
    owner: repository.owner,
    repoName: repository.repositoryName,
    tag: shortSha,
    subPath: cfg?.type === 'git_build' ? cfg.subPath : undefined,
  });
}
