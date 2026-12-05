import { PlatformReleaseEntry } from '../interfaces/release-manifest.interface';
import { compareVersions, isNewerThan } from './version-compare';

/**
 * The migrations an update from `from` to `to` applies. Each release counts
 * only the migrations added since the one before it, so an update that skips
 * releases applies theirs too.
 */
export function migrationsBetween(
  releases: Pick<PlatformReleaseEntry, 'version' | 'migrations'>[],
  from: string,
  to: string,
): number {
  return releases
    .filter((r) => {
      const upTo = compareVersions(r.version, to);
      return isNewerThan(r.version, from) && (upTo === -1 || upTo === 0);
    })
    .reduce((total, r) => total + (r.migrations ?? 0), 0);
}
