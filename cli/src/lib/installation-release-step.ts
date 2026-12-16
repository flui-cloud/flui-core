import { Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { ApiClient } from './api-client';
import { ConfigStorage } from './config-storage';
import { isNonInteractive } from './non-interactive';
import { confirmPrompt } from './prompts';
import {
  InstallationReleaseClient,
  classifyPlanFailure,
  controlClusterMismatch,
  releasableDestinations,
  releaseAccess,
  releaseFailures,
  resolveBackupChoice,
} from './installation-release';
import {
  renderReleasePlan,
  renderReleaseResult,
} from './installation-release-render';

export const RELEASE_FLAGS = {
  'delete-backups': Flags.boolean({
    description:
      'Also delete the backups in the destinations Flui provisioned, and the buckets Flui created once they are empty.',
    default: false,
    exclusive: ['keep-backups'],
  }),
  'keep-backups': Flags.boolean({
    description:
      'Leave the backups and their buckets in place. DNS records are withdrawn either way.',
    default: false,
    exclusive: ['delete-backups'],
  }),
  'skip-release': Flags.boolean({
    description:
      'Delete the servers without first withdrawing the DNS records and handling the backups this installation published.',
    default: false,
  }),
};

export interface ReleaseFlags {
  'delete-backups': boolean;
  'keep-backups': boolean;
  'skip-release': boolean;
  force: boolean;
}

export interface ReadyRelease {
  client: InstallationReleaseClient;
  deleteBackups: boolean;
  interactive: boolean;
}

export type ReleaseDecision =
  | { kind: 'release'; ready: ReadyRelease }
  | { kind: 'skip' }
  | { kind: 'stop' };

const say = (line: string) => console.log(line ? `   ${line}` : '');
const warn = (line: string) => console.log(chalk.yellow(`   ⚠ ${line}`));

/** Ends the destroy before anything is deleted, with exit code 1. */
function stop(message: string): { kind: 'stop' } {
  console.log(chalk.red(`\n❌ ${message}\n`));
  process.exitCode = 1;
  return { kind: 'stop' };
}

/**
 * Reads what the installation published and settles what happens to its
 * backups, before anything is deleted: a refusal here costs nothing.
 */
export async function prepareRelease(opts: {
  localCluster: { id: string; name: string };
  flags: ReleaseFlags;
  dryRun: boolean;
}): Promise<ReleaseDecision> {
  if (opts.flags['skip-release']) {
    say(
      chalk.dim(
        'Not releasing DNS records or backups (--skip-release): they are left as they are.\n',
      ),
    );
    return { kind: 'skip' };
  }
  const access = releaseAccess(new ConfigStorage());
  if (access.kind === 'unavailable') {
    warn(`${access.warning}\n`);
    return { kind: 'skip' };
  }
  const client = new InstallationReleaseClient(
    new ApiClient({ baseUrl: access.apiUrl, apiKey: access.apiKey }),
  );

  const spinner = ora('Reading what this installation published...').start();
  let plan;
  try {
    plan = await client.plan();
    spinner.stop();
  } catch (err) {
    spinner.stop();
    const failure = classifyPlanFailure(err, access.apiUrl);
    if (failure.kind === 'stop') return stop(failure.message);
    warn(`${failure.warning}\n`);
    return { kind: 'skip' };
  }

  const mismatch = controlClusterMismatch(
    plan,
    opts.localCluster,
    access.apiUrl,
  );
  if (mismatch) return stop(mismatch);

  console.log('');
  for (const line of renderReleasePlan(plan)) say(line);
  console.log('');
  if (opts.dryRun) return { kind: 'skip' };

  const interactive =
    !!process.stdin.isTTY && !isNonInteractive() && !opts.flags.force;
  const releasable = releasableDestinations(plan).length;
  const choice = resolveBackupChoice({
    deleteFlag: opts.flags['delete-backups'],
    keepFlag: opts.flags['keep-backups'],
    interactive,
    releasable,
  });
  if (choice.kind === 'refuse') return stop(choice.message);
  let deleteBackups = choice.kind === 'delete';
  if (choice.kind === 'ask') {
    const where =
      releasable === 1
        ? 'that destination'
        : `those ${releasable} destinations`;
    deleteBackups = await confirmPrompt(
      chalk.yellow(
        `   Delete the backups in ${where} too? They cannot be recovered afterwards`,
      ),
      false,
    );
  }
  say(
    deleteBackups
      ? chalk.red('Backups will be deleted.')
      : chalk.dim('Backups will be kept.'),
  );
  return { kind: 'release', ready: { client, deleteBackups, interactive } };
}

export async function runRelease(ready: ReadyRelease): Promise<boolean> {
  const spinner = ora(
    ready.deleteBackups
      ? 'Withdrawing DNS records and deleting backups...'
      : 'Withdrawing DNS records...',
  ).start();
  let result;
  try {
    result = await ready.client.release(ready.deleteBackups);
    spinner.succeed('Released what this installation published');
  } catch (err) {
    spinner.fail('Release failed');
    stop(
      `${err instanceof Error ? err.message : String(err)}\n` +
        '   No server has been deleted. Run `flui env destroy` again, or pass --skip-release to delete the servers without releasing.',
    );
    return false;
  }
  for (const line of renderReleaseResult(result)) say(line);
  console.log('');

  const failures = releaseFailures(result);
  if (failures === 0) return true;
  const goOn =
    ready.interactive &&
    (await confirmPrompt(
      chalk.yellow(
        '   Some of it could not be released. Delete the servers anyway?',
      ),
      false,
    ));
  if (goOn) return true;
  const items = failures === 1 ? 'One item' : `${failures} items`;
  stop(
    `${items} could not be released (listed above), and no server has been deleted. ` +
      'Run `flui env destroy` again once the cause is fixed, or pass --skip-release to delete the servers anyway.',
  );
  return false;
}
