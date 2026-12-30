import type { BackupArtifact } from './backup-client';
import { utcMoment } from './backup-activity-format';

/** Where the last backup of a temporary instance comes from and when it goes; null for any other backup. */
export function lastBackupLine({
  manifestSummary,
  expiresAt,
}: Pick<BackupArtifact, 'manifestSummary' | 'expiresAt'>): string | null {
  if (manifestSummary?.kind !== 'last-backup') return null;
  const { component, code, stack, pullRequest } =
    manifestSummary.lastBackup ?? {};
  return [
    `last backup of "${component}" in temporary instance ${code}`,
    stack ? ` of "${stack}"` : '',
    pullRequest
      ? `, pull request #${pullRequest.number} of ${pullRequest.repository}`
      : '',
    expiresAt ? `; deleted by itself ${utcMoment(expiresAt)}` : '',
  ].join('');
}
