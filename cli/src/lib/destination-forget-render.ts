import type {
  DestinationForgetPlan,
  DestinationForgetResult,
} from '../../../src/modules/backups/utils/destination-forget.util';
import { plural } from './installation-release-render';

function place(d: { bucket: string; pathPrefix: string | null }): string {
  return d.pathPrefix ? `${d.bucket}/${d.pathPrefix}` : d.bucket;
}

/** What the person has to know of the keys before Flui forgets its own. */
export function forgetKeyLines(
  encrypted: DestinationForgetPlan['encrypted'],
): string[] {
  const lines: string[] = [];
  const { fluiKey, ownPassphrase, keyFile } = encrypted;
  if (fluiKey > 0) {
    lines.push(
      `${plural(fluiKey, 'backup')} encrypted with a key only Flui has: ${fluiKey === 1 ? 'its' : 'their'} files cannot be opened afterwards`,
    );
  }
  if (ownPassphrase > 0) {
    lines.push(
      `${plural(ownPassphrase, 'backup')} encrypted with the passphrase you chose: keep it, the files do not open without it`,
    );
  }
  if (keyFile > 0) {
    lines.push(
      `${plural(keyFile, 'backup')} of Flui itself: keep the key file saved by "flui backup platform init", the files do not open without it`,
    );
  }
  return lines;
}

export function renderForgetPlan(plan: DestinationForgetPlan): string[] {
  const lines = [
    `Remove from Flui   ${plan.name}`,
    `Files              stay in ${place(plan)}, none is deleted`,
  ];
  lines.push(
    plan.backups > 0
      ? `Backups            ${plural(plan.backups, 'backup')} can no longer be restored from Flui`
      : 'Backups            none to lose',
  );
  if (plan.workspaceBackups > 0) {
    lines.push(
      `                   ${plan.workspaceBackups} of them with the files of Workspaces`,
    );
  }
  if (plan.schedulesRemoved.length > 0) {
    lines.push(
      `Stopped schedules  ${plan.schedulesRemoved.join(', ')} removed too`,
    );
  }
  for (const line of forgetKeyLines(plan.encrypted)) {
    lines.push(`Encryption         ${line}`);
  }
  return lines;
}

export function renderForgetResult(result: DestinationForgetResult): string {
  const parts = [`files left in ${place(result)}`];
  if (result.backupsForgotten > 0) {
    parts.push(`${plural(result.backupsForgotten, 'backup')} forgotten`);
  }
  if (result.schedulesRemoved > 0) {
    parts.push(
      `${plural(result.schedulesRemoved, 'stopped schedule')} removed`,
    );
  }
  return parts.join(', ');
}
