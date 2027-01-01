import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { ModelAccessClient } from '../../lib/model-access-client';
import { accessLines, useLines } from '../../lib/model-access-view';
import { resolveMainApp } from '../../lib/resolve-app';
import { resolveClusterRef } from '../../lib/resolve-cluster';

export default class InferenceApp extends Command {
  static readonly description =
    'The models an application may use, its limits, and what it used. What it asked and what it was answered is never kept.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop',
    '<%= config.bin %> <%= command.id %> shop --days 7',
  ];

  static readonly args = {
    app: Args.string({ description: 'Application name or ID', required: true }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description: 'Cluster name or ID (default: wherever the application is)',
    }),
    days: Flags.integer({
      description: 'How far back to count',
      default: 30,
      min: 1,
      max: 90,
    }),
    json: Flags.boolean({ description: 'Output as JSON', default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(InferenceApp);
    const cluster = flags.cluster
      ? (await resolveClusterRef(flags.cluster)).id
      : undefined;
    const app = await resolveMainApp(args.app, cluster);
    const client = ModelAccessClient.fromConfig();
    const access = await client.of(app.id);
    const used = await client.used(app.id, flags.days);
    if (flags.json) {
      this.log(JSON.stringify({ ...access, used }, null, 2));
      return;
    }
    this.log('');
    this.log(`   ${chalk.bold(app.name)}`);
    for (const line of accessLines(access)) this.log(`   ${line}`);
    this.log('');
    this.log(`   ${chalk.bold(`Used in ${flags.days} days`)}`);
    for (const line of useLines(used)) this.log(`   ${line}`);
    this.log('');
  }
}
