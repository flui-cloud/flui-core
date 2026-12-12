import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { resolveClusterRef } from '../../../lib/resolve-cluster';
import {
  SshAccessChange,
  SshAccessView,
  printSshChange,
  sshAccessApi,
  sshAccessPath,
  wayInLines,
} from '../../../lib/ssh-access-view';

export default class ClusterSshAccessPassword extends Command {
  static readonly summary =
    'Turn SSH password login off, or give each server its own setting back';

  static readonly description =
    'off: SSH stops accepting passwords on every server of the cluster. Each server checks the change, and puts its previous setting back on its own if Flui cannot log in again right after. ' +
    'Refused while a server accepts no personal key, unless --without-personal-key, and while your key has not logged in to a server open to everyone, unless --without-tried-key (try it first with `flui cluster ssh-access try-key`). ' +
    "on: removes Flui's rule, so each server's own setting applies again. " +
    'The provider console keeps taking the root password either way.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> my-cluster off --yes',
    '<%= config.bin %> <%= command.id %> my-cluster on',
  ];

  static readonly args = {
    cluster: Args.string({ description: 'Cluster name or ID', required: true }),
    state: Args.string({ options: ['off', 'on'], required: true }),
  };

  static readonly flags = {
    'without-personal-key': Flags.boolean({
      description:
        'Turn passwords off even where no personal key is accepted: the provider console stays the only way in when Flui cannot reach the server',
      default: false,
    }),
    'without-tried-key': Flags.boolean({
      description:
        'Turn passwords off even where your key has not logged in yet: a key that does not work shows only once passwords are off',
      default: false,
    }),
    yes: Flags.boolean({
      description: 'Proceed without asking',
      default: false,
    }),
    json: Flags.boolean({ description: 'Print the result as JSON' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ClusterSshAccessPassword);
    const { id, name } = await resolveClusterRef(args.cluster);
    const api = sshAccessApi();
    const off = args.state === 'off';

    if (off && !flags.yes) {
      const view = await api
        .get<SshAccessView>(sshAccessPath(id))
        .catch((error: Error) => this.error(error.message));
      this.log('');
      this.log(
        `  With passwords off, SSH on ${chalk.bold(name)} accepts only keys and Flui's certificates.`,
      );
      for (const line of wayInLines(view, name))
        this.log(chalk.dim(`  ${line}`));
      if (view.withoutPersonalKey.length) {
        this.log(
          chalk.yellow(
            `  No personal key on ${view.withoutPersonalKey.join(', ')}: add yours first with flui cluster ssh-access add-key ${name}.`,
          ),
        );
      }
      if (view.keyNotTried?.length) {
        this.log(
          chalk.yellow(
            `  No key has logged in to ${view.keyNotTried.join(', ')} yet: try yours first with flui cluster ssh-access try-key ${name}.`,
          ),
        );
      }
      this.log(chalk.dim('  Re-run with --yes to proceed.\n'));
      return;
    }

    const change = await api
      .put<SshAccessChange>(sshAccessPath(id, '/password-login'), {
        allowed: !off,
        ...(flags['without-personal-key'] ? { withoutPersonalKey: true } : {}),
        ...(flags['without-tried-key'] ? { withoutTriedKey: true } : {}),
      })
      .catch((error: Error) => this.error(error.message));
    if (flags.json) {
      this.log(JSON.stringify(change, null, 2));
      return;
    }
    const ok = printSshChange(
      (line) => this.log(line),
      change,
      off ? 'passwords off' : "server's own setting back",
    );
    if (!ok) this.exit(1);
  }
}
