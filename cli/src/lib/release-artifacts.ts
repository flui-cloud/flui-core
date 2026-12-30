import type { ApplicationRelease } from './services/cli-app.service';

type Artifacts = Pick<ApplicationRelease, 'commitSha' | 'digest'>;

export function shortCommit(release: Artifacts): string {
  return release.commitSha?.slice(0, 7) ?? '-';
}

export function shortDigest(release: Artifacts): string {
  if (release.digest === undefined) return '-';
  return release.digest?.replace(/^sha256:/, '').slice(0, 12) ?? 'unknown';
}
