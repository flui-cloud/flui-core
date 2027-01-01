import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import {
  BackupClient,
  type DestinationForgetPlan,
  type KeptDestination,
} from '../../../lib/backup-client';
import { printContextBanner } from '../../../lib/context-banner';
import {
  renderForgetPlan,
  renderForgetResult,
  renderKept,
} from '../../../lib/destination-forget-render';
import { confirmByTypingPrompt, confirmPrompt } from '../../../lib/prompts';

export default class BackupDestinationForget extends Command {
  static readonly description =
    'Remove your own storage from Flui and leave its files where they are. Its backups come back when you connect the same storage again. It works also when the storage or its key no longer exist.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> <id>',
    {
      description: 'Without asking, in a script',
      command: '<%= config.bin %> <%= command.id %> <id> --yes',
    },
    {
      description:
        'Delete the password too, also of a storage already removed: its files can never be opened again',
      command: '<%= config.bin %> <%= command.id %> <id> --for-good',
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
    'for-good': Flags.boolean({
      description:
        'Delete the password and the list of the backups too, instead of keeping them for when you connect the storage again',
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(BackupDestinationForget);
    printContextBanner();
    const client = BackupClient.fromConfig();
    const forGood = flags['for-good'];
    if (forGood) {
      const kept = (await client.listKeptDestinations()).find(
        (k) => k.id === args.id,
      );
      if (kept) return this.deleteKept(client, kept, flags.yes);
    }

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
    for (const line of renderForgetPlan(plan, forGood)) this.log(`   ${line}`);
    this.log('');

    if (!flags.yes && !(await this.confirmed(plan.name, plan.backups))) {
      this.log(chalk.green('Cancelled'));
      return;
    }

    const spinner = ora('Removing it from Flui...').start();
    try {
      const result = await client.forgetDestination(args.id, forGood);
      spinner.succeed(`${plan.name} removed from Flui`);
      this.log(`   ${renderForgetResult(result)}`);
    } catch (err) {
      spinner.fail(`Not removed: ${(err as Error).message}`);
      this.exit(1);
    }
  }

  private async deleteKept(
    client: BackupClient,
    kept: KeptDestination,
    yes: boolean,
  ): Promise<void> {
    this.log('');
    this.log(`   ${renderKept(kept)}`);
    this.log(
      '   Its files stay, but the password is deleted and they can never be opened again.',
    );
    this.log('');
    if (!yes && !(await this.confirmed(kept.name, kept.backups))) {
      this.log(chalk.green('Cancelled'));
      return;
    }
    const spinner = ora('Deleting what Flui keeps of it...').start();
    try {
      await client.deleteKeptDestination(kept.id);
      spinner.succeed(`${kept.name} forgotten for good`);
    } catch (err) {
      spinner.fail(`Not deleted: ${(err as Error).message}`);
      this.exit(1);
    }
  }

  private async confirmed(name: string, backups: number): Promise<boolean> {
    if (!process.stdin.isTTY) {
      this.error(`Pass --yes to remove ${name} from Flui non-interactively.`, {
        exit: 1,
      });
    }
    if (backups === 0) {
      return confirmPrompt(chalk.yellow(`   Remove ${name} from Flui?`), false);
    }
    return confirmByTypingPrompt(
      chalk.yellow(`   Type the destination name (${name}) to confirm`),
      name,
    );
  }
}
