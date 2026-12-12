import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolveClusterRef } from '../../../lib/resolve-cluster';
import {
  SshAccessView,
  sshAccessApi,
  sshAccessPath,
} from '../../../lib/ssh-access-view';
import {
  notTriedBecause,
  trialArgs,
  trialVerdict,
} from '../../../lib/ssh-key-trial';

export default class ClusterSshAccessTryKey extends Command {
  static readonly summary =
    'Log in to each server with your own key, before turning passwords off';

  static readonly description =
    'From this computer, logs in once to every server of the cluster whose SSH answers you, with your own key and passwords refused, ' +
    "then reads through Flui the server's SSH log to show which key got in. " +
    'Passwords can go off once your key has logged in everywhere. ' +
    'Uses your SSH agent and the keys in ~/.ssh, or --ssh-key.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> my-cluster',
    '<%= config.bin %> <%= command.id %> my-cluster --ssh-key ~/.ssh/work',
  ];

  static readonly args = {
    cluster: Args.string({ description: 'Cluster name or ID', required: true }),
  };

  static readonly flags = {
    'ssh-key': Flags.string({
      description:
        'The private key to try (default: your SSH agent and the keys in ~/.ssh)',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ClusterSshAccessTryKey);
    const sshKey = flags['ssh-key']?.replace(/^~(?=\/)/, homedir());
    if (sshKey && !existsSync(sshKey)) this.error(`No file at ${sshKey}.`);
    const { id, name } = await resolveClusterRef(args.cluster);
    const api = sshAccessApi();
    const read = () =>
      api
        .get<SshAccessView>(sshAccessPath(id))
        .catch((error: Error) => this.error(error.message));

    const before = await read();
    const startedAt = Date.now();
    const loggedIn = new Map<string, boolean>();
    this.log('');
    for (const node of before.nodes) {
      const skip = notTriedBecause(node, name);
      if (skip || !node.address || !node.user) {
        this.log(`  ${chalk.dim('–')} ${node.name}  ${chalk.dim(skip ?? '')}`);
        continue;
      }
      const argv = trialArgs(
        { address: node.address, user: node.user, port: node.port },
        sshKey,
      );
      this.log(chalk.dim(`  ${node.name}: ssh ${argv.join(' ')}`));
      const result = spawnSync('ssh', argv, { stdio: 'inherit' });
      if (result.error)
        this.error(`Could not run ssh: ${result.error.message}`);
      loggedIn.set(node.name, result.status === 0);
    }
    if (!loggedIn.size) {
      this.log('');
      return;
    }

    const after = await read();
    this.log('');
    let proven = 0;
    for (const [server, ok] of loggedIn) {
      const verdict = trialVerdict(
        ok,
        after.nodes.find((n) => n.name === server),
        startedAt,
      );
      if (verdict.outcome === 'proven') {
        proven += 1;
        this.log(
          `  ${chalk.green('✓')} ${server}  ${chalk.dim(`your key logged in: ${verdict.key}`)}`,
        );
      } else if (verdict.outcome === 'not-recorded') {
        this.log(
          `  ${chalk.yellow('!')} ${server}  your key logged in, but the server's SSH log does not show it: turn passwords off with --without-tried-key.`,
        );
      } else {
        const which = verdict.keys.length
          ? ` the private key of ${verdict.keys.join(', ')}`
          : ' your private key';
        this.log(
          `  ${chalk.red('✗')} ${server}  your key did not log in. Check that this computer holds${which}, or pass it with --ssh-key.`,
        );
      }
    }
    if (proven === loggedIn.size && after.passwordLogin !== 'off') {
      this.log('');
      this.log(
        `  Next: ${chalk.cyan(`flui cluster ssh-access password ${name} off`)}`,
      );
    }
    this.log('');
    if (proven < loggedIn.size) this.exit(1);
  }
}
