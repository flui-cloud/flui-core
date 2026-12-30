import { FindOperator, JsonContains, Not } from 'typeorm';
import type { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import { ArtifactLocationState } from '../enums/artifact-location-state.enum';

/** On the backup of a database that Flui makes right before it removes the temporary instance it was in. */
export const LAST_BACKUP_KIND = 'last-backup';

export const LAST_BACKUP_DAYS = 30;

/** Where it came from, kept on it because the instance is gone when anybody reads it. */
export interface LastBackupOrigin {
  instanceId: string;
  code: string;
  stack: string | null;
  component: string;
  pullRequest?: { repository: string; number: number };
}

type Summarized = Pick<BackupArtifactEntity, 'manifestSummary'>;

export const isLastBackup = (artifact: Summarized): boolean =>
  artifact.manifestSummary?.kind === LAST_BACKUP_KIND;

/** For a `where`: every backup but these, which are part of no chain and of no schedule. */
export const ONLY_LAST_BACKUPS = JsonContains({
  kind: LAST_BACKUP_KIND,
}) as FindOperator<any>;
export const NO_LAST_BACKUP = Not(ONLY_LAST_BACKUPS);
export const NO_LAST_BACKUP_SQL = `a."manifestSummary"->>'kind' IS DISTINCT FROM '${LAST_BACKUP_KIND}'`;

export const lastBackupEnd = (from: Date): Date =>
  new Date(from.getTime() + LAST_BACKUP_DAYS * 86_400_000);

const THERE = new Set([
  ArtifactLocationState.AVAILABLE,
  ArtifactLocationState.VERIFIED,
]);

/** It is being made, or was given up: there is nothing in it anybody can use. */
export const isUnfinishedLastBackup = (
  artifact: Pick<BackupArtifactEntity, 'manifestSummary' | 'locations'> & {
    metadata?: Record<string, unknown>;
  },
): boolean =>
  isLastBackup(artifact) &&
  !artifact.metadata?.deletionAskedAt &&
  !artifact.locations?.some((l) => THERE.has(l.state));

/** For whoever is about to load it: a dump is commands, and these were written by code nobody reviewed. */
export function whereLastBackupIsFrom(artifact: Summarized): string | null {
  if (!isLastBackup(artifact)) return null;
  const from = artifact.manifestSummary.lastBackup as LastBackupOrigin;
  const pull = from.pullRequest;
  return (
    `This is the last backup of "${from.component}" in the temporary instance ${from.code}` +
    (from.stack ? ` of "${from.stack}"` : '') +
    (pull
      ? `, made for pull request #${pull.number} of ${pull.repository}`
      : '') +
    '. What it holds was written by the code that ran there, and restoring it runs it with full rights in the new database. Restore it only if you trust that code.'
  );
}

export const FROM_TEMPORARY_INSTANCE_CODE = 'BACKUP_FROM_TEMPORARY_INSTANCE';

export const FROM_TEMPORARY_INSTANCE =
  'That the caller knows this is the last backup of a temporary instance: what it holds was written by the code that ran there, and restoring it runs it with full rights in the new database. Without it such a backup is refused, and the refusal says which instance it comes from. It asks for an approval every time.';

/** Asked of the person each time an agent says it. */
export const FROM_TEMPORARY_INSTANCE_ASKS = {
  asks: (body: unknown): boolean => {
    const said = (body as { fromTemporaryInstance?: unknown } | null)
      ?.fromTemporaryInstance;
    return said != null && said !== false;
  },
  consequence:
    'The backup is the last one of a temporary instance, and what it holds was written by the code that ran there. Restoring it runs that with full rights in the new database. Nothing that exists is changed.',
  only: true as const,
};
