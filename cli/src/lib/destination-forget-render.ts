import type {
  DestinationForgetPlan,
  DestinationForgetResult,
} from '../../../src/modules/backups/utils/destination-forget.util';
import type { KeptDestination } from '../../../src/modules/backups/utils/kept-destination.util';
import { plural } from './installation-release-render';

function place(d: { bucket: string; pathPrefix: string | null }): string {
  return d.pathPrefix ? `${d.bucket}/${d.pathPrefix}` : d.bucket;
}

/** What happens to the password that opens the files. */
export function forgetKeyLines(
  plan: Pick<DestinationForgetPlan, 'encrypted' | 'ownBackupOn'>,
  forGood: boolean,
): string[] {
  const lines: string[] = [];
  const { fluiKey, ownPassphrase, keyFile } = plan.encrypted;
  if (!forGood && fluiKey + ownPassphrase > 0) {
    lines.push(
      'Flui keeps the password aside and uses it again when you connect the same storage',
    );
  }
  if (forGood && fluiKey > 0) {
    lines.push(
      `${plural(fluiKey, 'backup')} with a password only Flui has: it is deleted, and ${fluiKey === 1 ? 'its' : 'their'} files can never be opened again`,
    );
  }
  if (forGood && ownPassphrase > 0) {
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

export function renderForgetPlan(
  plan: DestinationForgetPlan,
  forGood = false,
): string[] {
  const lines = [
    `Remove from Flui   ${plan.name}`,
    `Files              stay in ${place(plan)}, none is deleted`,
  ];
  lines.push(
    plan.backups > 0
      ? `Backups            ${plural(plan.backups, 'backup')} ${forGood ? 'can never be restored again' : 'cannot be restored until you connect this storage again'}`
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
  for (const line of forgetKeyLines(plan, forGood)) {
    lines.push(`Password           ${line}`);
  }
  if (!forGood && !plan.ownBackupOn && plan.backups > 0) {
    lines.push(
      `Warning            Flui's own backup does not work yet: if you lose this server, the password goes with it. Turn it on with "flui backup platform setup"`,
    );
  }
  return lines;
}

export function renderForgetResult(result: DestinationForgetResult): string {
  const parts = [`files left in ${place(result)}`];
  if (result.backupsForgotten > 0) {
    parts.push(
      result.kept
        ? `${plural(result.backupsForgotten, 'backup')} kept in mind for when you connect it again`
        : `${plural(result.backupsForgotten, 'backup')} forgotten for good`,
    );
  }
  if (result.schedulesRemoved > 0) {
    parts.push(
      `${plural(result.schedulesRemoved, 'stopped schedule')} removed`,
    );
  }
  return parts.join(', ');
}

export function renderKept(kept: KeptDestination): string {
  return `${kept.id}  ${kept.name}  ${place(kept)}  ${plural(kept.backups, 'backup')}, removed on ${kept.keptAt.slice(0, 10)}`;
}
