import { Args, Command, Errors, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import {
  NetworkSample,
  NetworkSpeed as Speed,
  linkLines,
  linkRows,
} from '../../lib/network-speed';
import { linkNamed, runSpeedTest, testLines } from '../../lib/network-test';
import { resolveClusterRef } from '../../lib/resolve-cluster';

export default class NetworkSpeed extends Command {
  static readonly description =
    'Show how quickly your clusters reach each other, or the servers of one cluster. Flui measures every 15 minutes; the dashboard shows it live.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> shop',
    '<%= config.bin %> <%= command.id %> --test shop,shop-edge',
    '<%= config.bin %> <%= command.id %> --json',
  ];

  static readonly args = {
    cluster: Args.string({
      description:
        'A cluster, by name or id, to see its servers instead of the clusters',
    }),
  };

  static readonly flags = {
    test: Flags.string({
      description:
        'Test how much the link between two of them carries, as <one>,<other>. Moves up to 200 MB, which your provider may charge for',
    }),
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
      if (flags.test) {
        await this.test(api, of, flags.test, flags.json);
        return;
      }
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
      if (error instanceof Errors.ExitError) throw error;
      this.error(error instanceof Error ? error.message : String(error));
    }
  }

  private async test(
    api: ApiClient,
    of: string,
    names: string,
    json: boolean,
  ): Promise<void> {
    const speed = await api.get<Speed>(`/infrastructure/network-speed${of}`);
    const pair = linkNamed(speed, names);
    const spinner = json ? null : ora('Testing…').start();
    const result = await runSpeedTest(api, of, pair.id).finally(() =>
      spinner?.stop(),
    );
    if (json) this.log(JSON.stringify(result, null, 2));
    else for (const line of testLines(pair, result)) this.log(`  ${line}`);
    if (result.problem) this.exit(1);
  }
}
