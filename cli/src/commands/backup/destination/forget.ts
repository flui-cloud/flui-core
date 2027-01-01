import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import {
  BackupClient,
  type DestinationForgetPlan,
} from '../../../lib/backup-client';
import { printContextBanner } from '../../../lib/context-banner';
import {
  renderForgetPlan,
  renderForgetResult,
} from '../../../lib/destination-forget-render';
import { confirmByTypingPrompt, confirmPrompt } from '../../../lib/prompts';

export default class BackupDestinationForget extends Command {
  static readonly description =
    'Remove your own storage from Flui and leave its files where they are. It works also when the storage or its key no longer exist.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> <id>',
    {
      description: 'Without asking, in a script',
      command: '<%= config.bin %> <%= command.id %> <id> --yes',
    },
  ];
  static readonly args = {
    id: Args.string({ required: true, description: 'Destination ID' }),
  };
  static readonly flags = {
    yes: Flags.boolean({
      char: 'y',
      description: 'Skip confirmation',
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(BackupDestinationForget);
    printContextBanner();
    const client = BackupClient.fromConfig();

    const reading = ora('Reading what would be forgotten...').start();
    let plan: DestinationForgetPlan;
    try {
      plan = await client.getDestinationForgetPlan(args.id);
      reading.stop();
    } catch (err) {
      reading.fail((err as Error).message);
      this.exit(1);
    }
    if (plan.refusal) this.error(plan.refusal, { exit: 1 });

    this.log('');
    for (const line of renderForgetPlan(plan)) this.log(`   ${line}`);
    this.log('');

    if (!flags.yes && !(await this.confirmed(plan))) {
      this.log(chalk.green('Cancelled'));
      return;
    }

    const spinner = ora('Removing it from Flui...').start();
    try {
      const result = await client.forgetDestination(args.id);
      spinner.succeed(`${plan.name} removed from Flui`);
      this.log(`   ${renderForgetResult(result)}`);
    } catch (err) {
      spinner.fail(`Not removed: ${(err as Error).message}`);
      this.exit(1);
    }
  }

  private async confirmed(plan: DestinationForgetPlan): Promise<boolean> {
    if (!process.stdin.isTTY) {
      this.error(
        `Pass --yes to remove ${plan.name} from Flui non-interactively.`,
        { exit: 1 },
      );
    }
    if (plan.backups === 0) {
      return confirmPrompt(
        chalk.yellow(`   Remove ${plan.name} from Flui?`),
        false,
      );
    }
    return confirmByTypingPrompt(
      chalk.yellow(`   Type the destination name (${plan.name}) to confirm`),
      plan.name,
    );
  }
}
