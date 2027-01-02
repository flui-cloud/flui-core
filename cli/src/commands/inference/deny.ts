import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { ModelAccessClient } from '../../lib/model-access-client';
import { confirmPrompt } from '../../lib/prompts';
import { resolveMainApp } from '../../lib/resolve-app';
import { resolveClusterRef } from '../../lib/resolve-cluster';

export default class InferenceDeny extends Command {
  static readonly description =
    'Take its models away from an application: its key stops working and the variables Flui wrote are removed';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop',
    '<%= config.bin %> <%= command.id %> shop --yes',
  ];

  static readonly args = {
    app: Args.string({ description: 'Application name or ID', required: true }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description: 'Cluster name or ID (default: wherever the application is)',
    }),
    yes: Flags.boolean({
      char: 'y',
      description: 'Do not ask for confirmation',
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(InferenceDeny);
    const cluster = flags.cluster
      ? (await resolveClusterRef(flags.cluster)).id
      : undefined;
    const app = await resolveMainApp(args.app, cluster);
    const client = ModelAccessClient.fromConfig();
    const access = await client.of(app.id);
    if (
      !flags.yes &&
      !(await confirmPrompt(
        `"${app.name}" will no longer reach ${access.models.join(', ')}. Go on?`,
      ))
    ) {
      return;
    }
    await client.take(app.id);
    this.log(chalk.green(`\n   "${app.name}" has no models any more.\n`));
  }
}
