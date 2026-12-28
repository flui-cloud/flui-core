import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import type { LeftoversDto } from 'src/modules/leftovers/leftovers.dto';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import { leftoversLines } from '../../lib/leftovers-view';
import { resolveClusterRef } from '../../lib/resolve-cluster';

export default class ClusterLeftovers extends Command {
  static readonly description =
    'List what deleted applications, projects, copies and installs left behind, ' +
    'with why it is still there and what to do about it. Nothing is ever removed.';

  static readonly summary = 'Find what deletions left behind';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --cluster production',
    '<%= config.bin %> <%= command.id %> --output json',
  ];

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description: 'Only this cluster, by name or ID (default: all of them)',
    }),
    output: Flags.string({
      char: 'o',
      description: 'Output format',
      options: ['table', 'json'],
      default: 'table',
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(ClusterLeftovers);
    const cfg = new ConfigStorage();
    const api = new ApiClient({
      baseUrl: cfg.getApiUrlOrThrow(),
      apiKey: cfg.getApiKeyOrThrow(),
    });

    const spinner = ora('Looking for what was left behind…').start();
    let found: LeftoversDto;
    try {
      const only = flags.cluster
        ? `?clusterId=${encodeURIComponent((await resolveClusterRef(flags.cluster)).id)}`
        : '';
      found = await api.get<LeftoversDto>(`/infrastructure/leftovers${only}`);
    } catch (error: any) {
      spinner.fail('Lookup failed');
      console.log(
        chalk.red(
          `\n  Error: ${error.response?.data?.message ?? error.message}\n`,
        ),
      );
      this.exit(1);
    }
    spinner.stop();

    if (flags.output === 'json') {
      console.log(JSON.stringify(found, null, 2));
      return;
    }
    console.log(leftoversLines(found.clusters).join('\n'));
  }
}
