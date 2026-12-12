import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { closeNestApp, getNestApp } from '../../lib/nest-app';
import {
  GIVE_BACK_PASSWORD_NOTE,
  giveBackGuideLines,
  giveBackOverSsh,
} from '../../lib/own-server-give-back';
import { ownServerGiveBackScript } from '../../../../src/modules/infrastructure/clusters/utils/own-server-give-back';
import { CliSshService } from '../../services/cli-ssh.service';

export default class ClusterUninstallCommand extends Command {
  static readonly description =
    "The command that gives one of your own servers back: it removes everything Flui installed there, and Flui's own way in last, keeping your keys, users and packages. Deleting a cluster on your own servers already does this on every server Flui reaches; this is for a server it could not. Printed to run on the server, or run here with --run over an SSH key that already opens it.";

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --script',
    '<%= config.bin %> <%= command.id %> --run --host 203.0.113.10',
    '<%= config.bin %> <%= command.id %> --run --host 203.0.113.10 --user ubuntu --ssh-key ~/.ssh/id_ed25519',
  ];

  static readonly flags = {
    script: Flags.boolean({
      description: 'Print the script the command carries, to read it first.',
      default: false,
    }),
    run: Flags.boolean({
      description:
        'Open the server with an SSH key of yours that already opens it and give it back. Nothing is added to the server.',
      default: false,
    }),
    host: Flags.string({
      description: 'With --run: address of the server.',
    }),
    port: Flags.integer({
      description: 'With --run: SSH port of the server.',
      default: 22,
    }),
    user: Flags.string({
      description:
        'With --run: SSH user on the server, root or one with sudo that needs no password.',
      default: 'root',
    }),
    'ssh-key': Flags.string({
      description:
        'With --run: private key that opens the server. Without it, ~/.ssh/id_ed25519, ~/.ssh/id_rsa and the key Flui keeps for you are tried.',
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(ClusterUninstallCommand);

    if (flags.script) {
      process.stdout.write(ownServerGiveBackScript());
      return;
    }
    if (!flags.run) {
      console.log('');
      for (const line of giveBackGuideLines()) console.log(line);
      return;
    }

    if (!flags.host) {
      this.error('--run needs --host <address>, the server to give back.', {
        exit: 1,
      });
    }
    const host = flags.host;
    const spinner = ora(
      `Giving back ${flags.user}@${host}; removing the cluster software can take a few minutes…`,
    ).start();
    let result: Awaited<ReturnType<typeof giveBackOverSsh>>;
    try {
      const app = await getNestApp();
      result = await giveBackOverSsh(app.get(CliSshService), {
        host,
        port: flags.port,
        user: flags.user,
        sshKey: flags['ssh-key'],
      });
    } finally {
      await closeNestApp();
    }

    if (result.outcome === 'given-back') {
      spinner.succeed(chalk.green(`${host} is given back`));
      if (result.passwordRuleKept) console.log(`  ${GIVE_BACK_PASSWORD_NOTE}`);
      console.log('');
      return;
    }
    spinner.fail(
      result.outcome === 'incomplete'
        ? `${host} is only partly given back`
        : `${host} is not given back`,
    );
    console.log(chalk.red(`  ${result.problem}\n`));
    this.exit(1);
  }
}
