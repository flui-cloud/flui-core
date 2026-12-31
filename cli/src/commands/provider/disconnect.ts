import { Args, Command, Flags } from '@oclif/core';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import { InstallationProviders } from '../../lib/installation-providers';
import { confirmPrompt } from '../../lib/prompts';

export default class ProviderDisconnect extends Command {
  static readonly description =
    'Disconnect a provider and delete the key Flui keeps for it. Refused while clusters, domains or mail still need the key.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> vultr',
    '<%= config.bin %> <%= command.id %> vultr --yes',
  ];

  static readonly args = {
    provider: Args.string({
      description:
        'A connected provider, as `flui provider list` names it (hetzner, scaleway, ovh, …)',
      required: true,
    }),
  };

  static readonly flags = {
    yes: Flags.boolean({ char: 'y', description: 'Do not ask first' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ProviderDisconnect);
    const config = new ConfigStorage();
    const provider = args.provider.toLowerCase();
    try {
      const providers = new InstallationProviders(
        new ApiClient({
          baseUrl: config.getApiUrlOrThrow(),
          apiKey: config.getApiKeyOrThrow(),
        }),
      );
      const sure =
        flags.yes ||
        (await confirmPrompt(
          `Disconnect ${provider} and delete its key from this installation?`,
          false,
        ));
      if (!sure) return;
      await providers.disconnect(provider);
      this.log(
        `\n  ${provider} is disconnected. The key still works at the provider: revoke it there too.\n`,
      );
    } catch (error) {
      this.error(error instanceof Error ? error.message : String(error));
    }
  }
}
