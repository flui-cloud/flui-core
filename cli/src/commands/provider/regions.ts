import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import {
  InstallationProviders,
  RegionChoice,
} from '../../lib/installation-providers';

export default class ProviderRegions extends Command {
  static readonly description =
    'Show the regions of a connected provider and choose the ones offered when you create a cluster. Clusters that already run elsewhere are not touched.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> hetzner',
    '<%= config.bin %> <%= command.id %> hetzner --set nbg1,fsn1',
    '<%= config.bin %> <%= command.id %> hetzner --all',
  ];

  static readonly args = {
    provider: Args.string({
      description:
        'A connected provider, as `flui provider list` names it (hetzner, scaleway, ovh, …)',
      required: true,
    }),
  };

  static readonly flags = {
    set: Flags.string({
      description: 'Comma-separated regions to offer, in place of the ones now',
      exclusive: ['all'],
    }),
    all: Flags.boolean({ description: 'Offer every region of the provider' }),
    json: Flags.boolean({ description: 'Print the regions as JSON' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ProviderRegions);
    const config = new ConfigStorage();
    const providers = new InstallationProviders(
      new ApiClient({
        baseUrl: config.getApiUrlOrThrow(),
        apiKey: config.getApiKeyOrThrow(),
      }),
    );
    const provider = args.provider.toLowerCase();
    try {
      if (flags.set !== undefined) {
        await providers.chooseRegions(
          provider,
          flags.set
            .split(',')
            .map((r) => r.trim())
            .filter(Boolean),
        );
      } else if (flags.all) {
        await providers.chooseRegions(provider, 'all');
      }
      this.show(await providers.regions(provider), flags.json);
    } catch (error) {
      this.error(error instanceof Error ? error.message : String(error));
    }
  }

  private show(regions: RegionChoice[], json: boolean): void {
    if (json) {
      this.log(JSON.stringify(regions, null, 2));
      return;
    }
    this.log('');
    for (const r of regions) {
      const state = r.offered
        ? chalk.green('offered')
        : chalk.dim('not chosen');
      this.log(
        `  ${chalk.bold(r.id.padEnd(16))} ${r.name.padEnd(24)} ${state}`,
      );
    }
    this.log('');
  }
}
