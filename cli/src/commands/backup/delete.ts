import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { BackupArtifact, BackupClient } from '../../lib/backup-client';
import { printContextBanner } from '../../lib/context-banner';
import { lastBackupLine } from '../../lib/last-backup';
import { confirmPrompt } from '../../lib/prompts';
import { listClusters } from '../../lib/cluster-listing';

export default class BackupDelete extends Command {
  static readonly description =
    'Delete the last backup of a temporary instance before its time. Only those: any other backup may be what later ones are built on, and goes when it is older than its policy keeps it.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> <backup-id>',
    '<%= config.bin %> <%= command.id %> <backup-id> --yes',
  ];

  static readonly args = {
    id: Args.string({
      required: true,
      description: 'Backup ID (see `flui backup list`)',
    }),
  };

  static readonly flags = {
    yes: Flags.boolean({
      char: 'y',
      description: 'Skip confirmation',
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(BackupDelete);
    printContextBanner();
    const client = BackupClient.fromConfig();
    if (!flags.yes) {
      const found = await this.find(client, args.id);
      const what = (found && lastBackupLine(found)) ?? `backup ${args.id}`;
      const ok = await confirmPrompt(
        chalk.yellow(`Delete the ${what}? It cannot be restored after that.`),
        false,
      );
      if (!ok) {
        this.log(chalk.green('Cancelled'));
        return;
      }
    }
    const spinner = ora('Deleting the backup...').start();
    try {
      const { deleted, reason } = await client.deleteArtifact(args.id);
      if (deleted) {
        spinner.succeed(`Deleted ${args.id}`);
        return;
      }
      spinner.warn(reason ?? 'It is not deleted yet. Flui goes on trying.');
    } catch (err) {
      spinner.fail(`Not deleted: ${(err as Error).message}`);
    }
    this.exit(1);
  }

  /** For the question only: one of a cluster that is gone is asked about by its id. */
  private async find(
    client: BackupClient,
    id: string,
  ): Promise<BackupArtifact | undefined> {
    const { clusters } = await listClusters();
    for (const cluster of clusters) {
      const all = await client
        .listArtifacts({ clusterId: cluster.id })
        .catch(() => []);
      const found = all.find((a) => a.id === id);
      if (found) return found;
    }
    return undefined;
  }
}
