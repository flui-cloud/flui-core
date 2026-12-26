import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { SandboxClient, SandboxTrial } from '../../lib/sandbox-client';
import { printContextBanner } from '../../lib/context-banner';

export function colorTrialState(state: string): string {
  switch (state) {
    case 'active':
      return chalk.green(state);
    case 'waiting':
    case 'invited':
      return chalk.cyan(state);
    case 'waitlisted':
      return chalk.blue('waiting list');
    case 'ended':
      return chalk.yellow(state);
    default:
      return chalk.dim(state);
  }
}

const day = (iso: string | null): string => (iso ? iso.slice(0, 10) : '—');

function remaining(t: SandboxTrial): string {
  if (t.closedAt) return chalk.dim(`deleted ${day(t.closedAt)}`);
  if (t.state === 'ended') {
    return Date.parse(t.graceEndsAt ?? '') > Date.now()
      ? chalk.dim(`kept until ${day(t.graceEndsAt)}`)
      : chalk.dim('being deleted');
  }
  if (t.state === 'waitlisted')
    return chalk.dim('invited when a space is free');
  if (t.invitationEndsAt) {
    return Date.parse(t.invitationEndsAt) > Date.now()
      ? chalk.dim(`space kept until ${day(t.invitationEndsAt)}`)
      : chalk.yellow(`invitation expired ${day(t.invitationEndsAt)}`);
  }
  if (!t.startedAt) return chalk.dim(`${t.days}d from first deploy`);
  return `${t.daysLeft}d left, until ${day(t.endsAt)}`;
}

export function trialLines(t: SandboxTrial): string[] {
  const who = t.email ?? chalk.dim(t.userId ?? t.id);
  const cohort = t.cohort === 'early' ? chalk.magenta(' early') : '';
  const lines = [
    `   ${chalk.bold(who)}${cohort}  ${colorTrialState(t.state)}  ${remaining(t)}`,
  ];
  const details = [
    t.area ? `space ${t.area}` : null,
    t.lastSeenAt ? `seen ${day(t.lastSeenAt)}` : null,
    t.changes ? `${t.changes} change${t.changes === 1 ? '' : 's'}` : null,
  ].filter(Boolean);
  if (details.length) lines.push(chalk.dim(`     ${details.join(' · ')}`));
  if (t.suspendedAt) {
    lines.push(
      chalk.yellow(
        `     suspended ${day(t.suspendedAt)}: ${t.suspendedReason ?? 'no reason given'}`,
      ),
    );
  }
  if (t.endNotice === 'pending') {
    lines.push(
      chalk.dim('     the end could not be mailed; the deletion does not wait'),
    );
  }
  if (t.note) lines.push(chalk.dim(`     note: ${t.note}`));
  return lines;
}

/** The demo's trials: who has one, how long it runs, and what is left of it. */
export default class SandboxTrials extends Command {
  static readonly description =
    'List the trials of the demo guests: length, days left, and their space';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --json',
  ];
  static readonly flags = {
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(SandboxTrials);
    printContextBanner();
    const trials = await SandboxClient.fromConfig().listTrials();

    if (flags.json) {
      this.log(JSON.stringify(trials, null, 2));
      return;
    }
    if (trials.length === 0) {
      this.log(chalk.dim('\n   No trials yet.\n'));
      return;
    }
    this.log('');
    for (const t of trials) {
      for (const line of trialLines(t)) this.log(line);
    }
    this.log('');
  }
}
