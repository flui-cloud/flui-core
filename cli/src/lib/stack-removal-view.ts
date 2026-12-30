import chalk from 'chalk';
import { moment, section } from './stack-copy-words';
import type { Instance, InstanceRemoval } from './stack-copy-client';

export function removalLines(name: string, r: InstanceRemoval): string[] {
  const size = r.volumesKnown ? ` (${r.totalLabel})` : '';
  return [
    '',
    `   Removing ${chalk.bold(name)} takes away`,
    ...section(
      'Applications',
      r.applications.map((a) => a.name),
    ),
    ...section(
      'Databases',
      r.databases.map((d) => [d.name, d.engine].filter(Boolean).join('  ')),
    ),
    ...section(
      `Data${size}`,
      r.volumesKnown
        ? r.volumes.map(
            (v) => `${v.name} of ${v.applicationName}  ${v.sizeLabel}`,
          )
        : ['could not be read: there may be some'],
    ),
    ...(r.dataWarning ? ['', chalk.yellow(`   ${r.dataWarning}`)] : []),
    ...r.notes.map((note) => `   ${note}`),
    '   The stack it came from does not change.',
  ];
}

/** What `--last-backup` keeps, or that it could. An older Flui does not say. */
export function lastBackupPlanLines(
  { lastBackup }: Pick<InstanceRemoval, 'lastBackup'>,
  asked: boolean | undefined,
): string[] {
  if (!lastBackup || asked === false) return [];
  const { possible, reason, databases, notKept, keptUntil } = lastBackup;
  if (!asked) {
    return possible ? ['   To back up its databases first: --last-backup'] : [];
  }
  if (!possible) {
    return ['', chalk.yellow(`   No last backup can be made. ${reason}`)];
  }
  return [
    ...section(
      'Backed up first',
      databases.map((d) => `${chalk.bold(d.name)}  in ${d.destination}`),
    ),
    ...section('Not kept', notKept),
    '',
    `   Nothing is removed until that is stored. The backup is deleted by itself ${moment(new Date(keptUntil).toISOString())}.`,
    ...(reason ? [`   ${reason}`] : []),
  ];
}

const LAST_BACKUP_STATES: Record<string, string> = {
  going: 'being made: nothing is removed until it is stored',
  blocked: 'cannot be made, so nothing is removed',
  waking: 'waits for the instance to wake up',
  asleep: 'cannot be made while the instance is asleep, so nothing is removed',
};

export function lastBackupLines({
  lastBackup,
}: Pick<Instance, 'lastBackup'>): string[] {
  if (!lastBackup) return [];
  const { state, reason, databases } = lastBackup;
  return section('Last backup', [
    LAST_BACKUP_STATES[state] ?? state,
    ...databases.map(
      (d) =>
        `${chalk.bold(d.name)}  ${d.stored ? 'stored' : 'not stored yet'}  in ${d.destination}`,
    ),
    ...(reason ? [chalk.yellow(reason)] : []),
  ]);
}

export function remainLines({ remains }: Pick<Instance, 'remains'>): string[] {
  return section(
    'Still there',
    remains.map((r) => {
      const where = r.where ? ` (${r.where})` : '';
      const why = r.reason ? `: ${r.reason}` : '';
      return `${r.kind} ${chalk.bold(r.name)}${where}${why}${r.leftToYou ? chalk.yellow('  Flui does not remove it: that is left to you') : ''}`;
    }),
  );
}
