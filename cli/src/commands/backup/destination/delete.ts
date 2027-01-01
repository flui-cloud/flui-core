import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { BackupClient } from '../../../lib/backup-client';
import { confirmByTypingPrompt, confirmPrompt } from '../../../lib/prompts';
import { printContextBanner } from '../../../lib/context-banner';
import {
  renderDestinationPlan,
  renderDestinationResult,
} from '../../../lib/installation-release-render';

export default class BackupDestinationDelete extends Command {
  static readonly description = 'Delete a backup destination';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> <id>',
    {
      description:
        'Also delete its backups, and the bucket when Flui created it and nothing else is left in it',
      command: '<%= config.bin %> <%= command.id %> <id> --delete-data',
    },
    {
      description:
        'For your own storage that still holds backups: remove it from Flui, keep the files',
      command: '<%= config.bin %> backup destination forget <id>',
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
    'delete-data': Flags.boolean({
      description:
        'Also delete the backups in its folder, then the bucket when Flui created it and nothing else is left in it. Only for a destination Flui provisioned.',
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(BackupDestinationDelete);
    printContextBanner();
    const client = BackupClient.fromConfig();

    if (flags['delete-data']) {
      await this.deleteWithData(client, args.id, flags.yes);
      return;
    }

    if (!flags.yes) {
      const ok = await confirmPrompt(
        chalk.yellow(
          `Delete destination ${args.id}? Its backups stay in the bucket (pass --delete-data to delete them too).`,
        ),
        false,
      );
      if (!ok) {
        this.log(chalk.green('Cancelled'));
        return;
      }
    }

    const spinner = ora('Deleting destination...').start();
    try {
      await client.deleteDestination(args.id);
      spinner.succeed(`Deleted ${args.id}`);
    } catch (err) {
      spinner.fail(`Delete failed: ${(err as Error).message}`);
      this.exit(1);
    }
  }

  private async deleteWithData(
    client: BackupClient,
    id: string,
    yes: boolean,
  ): Promise<void> {
    const reading = ora('Reading what the destination holds...').start();
    let plan;
    try {
      plan = await client.getDestinationReleasePlan(id);
      reading.stop();
    } catch (err) {
      reading.fail((err as Error).message);
      this.exit(1);
    }
    if (plan.refusal) this.error(plan.refusal, { exit: 1 });

    this.log('');
    for (const line of renderDestinationPlan(plan)) this.log(`   ${line}`);
    this.log('');

    if (!yes && !(await this.confirmDataDeletion(plan))) {
      this.log(chalk.green('Cancelled'));
      return;
    }

    const spinner = ora('Deleting backups and destination...').start();
    try {
      const result = await client.deleteDestinationWithData(id);
      spinner.succeed('Destination deleted with its backups');
      this.log(`   ${renderDestinationResult(result).trim()}`);
      if (result.policiesRemoved > 0) {
        this.log(
          chalk.dim(
            `   ${result.policiesRemoved} backup ${result.policiesRemoved === 1 ? 'policy that wrote' : 'policies that wrote'} here first removed`,
          ),
        );
      }
    } catch (err) {
      spinner.fail(`Delete failed: ${(err as Error).message}`);
      this.exit(1);
    }
  }

  private async confirmDataDeletion(plan: {
    name: string;
    backups: number;
    objects: number | null;
  }): Promise<boolean> {
    const holdsData = plan.backups > 0 || (plan.objects ?? 1) > 0;
    if (!holdsData) {
      return confirmPrompt(
        chalk.yellow(`Delete ${plan.name}? It holds no backups`),
        false,
      );
    }
    if (!process.stdin.isTTY) {
      this.error(
        `${plan.name} still holds backups. Pass --yes to delete them non-interactively.`,
        { exit: 1 },
      );
    }
    this.log(
      chalk.red(
        `   The backups in ${plan.name} cannot be recovered once deleted.`,
      ),
    );
    return confirmByTypingPrompt(
      chalk.yellow(`   Type the destination name (${plan.name}) to confirm`),
      plan.name,
    );
  }
}
