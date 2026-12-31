import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import {
  NetworkSample,
  NetworkSpeed as Speed,
  linkLines,
  linkRows,
} from '../../lib/network-speed';
import { resolveClusterRef } from '../../lib/resolve-cluster';

export default class NetworkSpeed extends Command {
  static readonly description =
    'Show how quickly your clusters reach each other, or the servers of one cluster. Flui measures every 15 minutes; the dashboard shows it live.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> shop',
    '<%= config.bin %> <%= command.id %> --json',
  ];

  static readonly args = {
    cluster: Args.string({
      description:
        'A cluster, by name or id, to see its servers instead of the clusters',
    }),
  };

  static readonly flags = {
    json: Flags.boolean({ description: 'Print the measures as JSON' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(NetworkSpeed);
    const config = new ConfigStorage();
    const api = new ApiClient({
      baseUrl: config.getApiUrlOrThrow(),
      apiKey: config.getApiKeyOrThrow(),
    });
    try {
      const of = args.cluster
        ? `?cluster=${(await resolveClusterRef(args.cluster)).id}`
        : '';
      const [speed, history] = await Promise.all([
        api.get<Speed>(`/infrastructure/network-speed${of}`),
        api.get<NetworkSample[]>(`/infrastructure/network-speed/history${of}`),
      ]);
      const rows = linkRows(speed, history);
      if (flags.json) {
        this.log(JSON.stringify(rows, null, 2));
        return;
      }
      this.log('');
      if (rows.length === 0) {
        this.log(
          `  Nothing to measure: it takes two running ${args.cluster ? 'servers' : 'clusters'}.`,
        );
      }
      for (const line of linkLines(rows)) this.log(`  ${line}`);
      if (speed.left > 0) {
        this.log(chalk.dim(`  ${speed.left} more are not measured.`));
      }
      this.log('');
    } catch (error) {
      this.error(error instanceof Error ? error.message : String(error));
    }
  }
}
