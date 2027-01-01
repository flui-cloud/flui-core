import type { WorkspaceCopyEntity } from '../../workspaces/entities/workspace-copy.entity';
import type { BackupArtifactLocationEntity } from '../entities/backup-artifact-location.entity';
import type { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import type { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { ArtifactLocationState } from '../enums/artifact-location-state.enum';

/** What is kept of a destination: everything but its keys and its password. */
export type KeptDestinationRow = Pick<
  BackupDestinationEntity,
  | 'name'
  | 'provider'
  | 'endpoint'
  | 'region'
  | 'bucket'
  | 'pathPrefix'
  | 'encryptionMode'
  | 'metadata'
>;

export interface KeptRecords {
  artifacts: BackupArtifactEntity[];
  locations: BackupArtifactLocationEntity[];
  workspaceCopies: WorkspaceCopyEntity[];
}

export interface KeptDestination {
  id: string;
  name: string;
  provider: string;
  endpoint: string;
  region: string;
  bucket: string;
  pathPrefix: string | null;
  /** Backups that can be restored again once the storage is connected. */
  backups: number;
  keptAt: string;
}

/** Where a storage is, whichever way its address was typed. */
export function placeOf(d: {
  endpoint: string;
  bucket: string;
  pathPrefix?: string | null;
}): string {
  const host = d.endpoint
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9+.-]+:\/\//, '')
    .split('/')[0]
    .replace(/:(443|80)$/, '');
  const prefix = (d.pathPrefix ?? '').split('/').filter(Boolean).join('/');
  return [host, d.bucket, prefix].filter(Boolean).join('/');
}

export function keptDestinationRow(
  dest: BackupDestinationEntity,
): KeptDestinationRow {
  const { name, provider, endpoint, region, bucket, pathPrefix } = dest;
  const { encryptionMode, metadata } = dest;
  return {
    name,
    provider,
    endpoint,
    region,
    bucket,
    pathPrefix,
    encryptionMode,
    metadata,
  };
}

export function restorableIn(records: KeptRecords): number {
  const there = records.locations.filter(
    (l) =>
      l.state === ArtifactLocationState.AVAILABLE ||
      l.state === ArtifactLocationState.VERIFIED,
  );
  return (
    there.length +
    records.workspaceCopies.filter((c) => c.status === 'done').length
  );
}

/**
 * Backups do not age while Flui does not look after them: with their old end
 * date, the first clean-up would delete the files of someone who has just
 * connected the storage again to restore them.
 */
export function endAfterPause(
  expiresAt: Date | string | null | undefined,
  keptAt: Date,
  now: Date,
): Date | undefined {
  if (!expiresAt) return undefined;
  const paused = Math.max(0, now.getTime() - new Date(keptAt).getTime());
  return new Date(new Date(expiresAt).getTime() + paused);
}
