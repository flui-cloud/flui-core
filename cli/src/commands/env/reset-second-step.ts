import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { resolveClusterSshTarget } from '../../lib/cluster-ssh-target';
import { printContextBanner } from '../../lib/context-banner';
import { closeNestApp, getNestApp } from '../../lib/nest-app';
import { confirmPrompt } from '../../lib/prompts';
import {
  SECOND_STEPS_COMMAND,
  SecondSteps,
  readSecondSteps,
  secondStepsScript,
} from '../../lib/second-steps';
import { CliControlClusterService } from '../../services/cli-control-cluster.service';
import { CliSshService } from '../../services/cli-ssh.service';

export default class EnvResetSecondStep extends Command {
  static readonly description =
    'Let a person who lost their phone sign in again with the password alone: removes their ' +
    'authenticator app and every device they added. It goes through the server, so it works ' +
    'when nobody can sign in to Flui, the only administrator included. The password stays as it is.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> ada@example.com',
    '<%= config.bin %> <%= command.id %> ada@example.com --yes',
  ];

  static readonly args = {
    person: Args.string({
      description: 'The email they sign in with',
      required: true,
    }),
  };

  static readonly flags = {
    yes: Flags.boolean({ char: 'y', description: 'Do not ask first' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(EnvResetSecondStep);
    printContextBanner();
    const spinner = ora('Asking the server...').start();
    try {
      const app = await getNestApp();
      const cluster = await app
        .get(CliControlClusterService)
        .getControlCluster();
      if (!cluster?.masterIpAddress) {
        throw new Error('No Flui installation found in this profile');
      }
      const ssh = resolveClusterSshTarget(cluster, cluster.masterIpAddress);
      const ask = async (remove: boolean): Promise<SecondSteps> =>
        readSecondSteps(
          await app
            .get(CliSshService)
            .sshExec(
              ssh.host,
              SECOND_STEPS_COMMAND,
              ssh.user,
              ssh.port,
              undefined,
              secondStepsScript(args.person, remove),
            ),
        );

      const { person, steps = [] } = await ask(false);
      if (!steps.length) {
        spinner.succeed(`${person} already signs in with the password alone`);
        return;
      }
      spinner.stop();
      this.log(`\n  ${chalk.bold(person)} signs in with:`);
      for (const step of steps) this.log(`    • ${step}`);
      this.log('');
      if (!flags.yes && !(await confirmPrompt('  Remove them all?', false))) {
        return;
      }
      spinner.start('Removing...');
      await ask(true);
      spinner.succeed(`${person} signs in with the password alone`);
      this.log(
        chalk.dim(
          '\n  Next: sign in, sign out the lost device under Account, then add a new one.\n',
        ),
      );
    } catch (error) {
      spinner.fail((error as Error).message);
      this.exitCode = 1;
    } finally {
      await closeNestApp();
      if (this.exitCode) this.exit(this.exitCode);
    }
  }

  private exitCode = 0;
}
