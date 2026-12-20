import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import { InstallationProviders } from '../../lib/installation-providers';

export default class ProviderList extends Command {
  static readonly description =
    'List the cloud providers this installation knows, and which ones it holds a key for.';

  static readonly examples = ['<%= config.bin %> <%= command.id %>'];

  static readonly flags = {
    json: Flags.boolean({ description: 'Print the list as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(ProviderList);
    const config = new ConfigStorage();
    const providers = new InstallationProviders(
      new ApiClient({
        baseUrl: config.getApiUrlOrThrow(),
        apiKey: config.getApiKeyOrThrow(),
      }),
    );
    const [definitions, configurations] = await Promise.all([
      providers.definitions(),
      providers.configurations(),
    ]);
    const rows = definitions
      .filter((d) => d.enabled)
      .map((d) => {
        const c = configurations.find((x) => x.provider === d.id);
        return {
          provider: d.id,
          name: d.displayName,
          connected: Boolean(c),
          status: c?.status ?? null,
          regions: c?.enabledRegions ?? [],
        };
      });

    if (flags.json) {
      this.log(JSON.stringify(rows, null, 2));
      return;
    }
    this.log('');
    for (const r of rows) {
      const state = r.connected
        ? chalk.green(`connected (${r.status})`)
        : chalk.dim('not connected');
      this.log(`  ${chalk.bold(r.provider.padEnd(10))} ${state}`);
      if (r.regions.length > 0) {
        this.log(chalk.dim(`             regions: ${r.regions.join(', ')}`));
      }
    }
    if (rows.some((r) => !r.connected)) {
      this.log(
        chalk.dim('\n  Connect one with `flui provider connect <provider>`.'),
      );
    }
    this.log('');
  }
}
