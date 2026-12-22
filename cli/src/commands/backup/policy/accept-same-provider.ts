import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { BackupClient } from '../../../lib/backup-client';
import { printContextBanner } from '../../../lib/context-banner';

export default class BackupPolicyAcceptSameProvider extends Command {
  static readonly description =
    "Keep a policy's backups at the same provider as its cluster, accepting that an outage of that provider takes the cluster and its backups together";

  static readonly examples = [
    '<%= config.bin %> backup policy accept-same-provider <policy-id>',
    '<%= config.bin %> backup policy accept-same-provider <policy-id> --withdraw',
  ];

  static readonly args = {
    id: Args.string({ required: true, description: 'Policy id' }),
  };

  static readonly flags = {
    withdraw: Flags.boolean({
      description:
        "Take the acceptance back: the policy refuses a destination at its cluster's provider again",
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(BackupPolicyAcceptSameProvider);
    printContextBanner();
    const spinner = ora('Saving...').start();
    try {
      await BackupClient.fromConfig().updatePolicyOptions(args.id, {
        sameProviderAck: !flags.withdraw,
      });
      spinner.succeed(
        flags.withdraw
          ? `${args.id} refuses a destination at its cluster's provider again`
          : `${args.id} may keep its backups at its cluster's provider`,
      );
      if (!flags.withdraw) {
        this.log(
          chalk.dim(
            '  An outage of that provider takes the cluster and its backups together. A destination on another provider removes that risk:\n' +
              '  flui provider connect <provider>, then flui backup quick-setup',
          ),
        );
      }
    } catch (err) {
      spinner.fail(`Not saved: ${(err as Error).message}`);
      this.exit(1);
    }
  }
}
