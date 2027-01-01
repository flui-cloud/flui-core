import { Args, Command, Flags } from '@oclif/core';
import ora from 'ora';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import {
  ProviderKeys as Keys,
  dnsLines,
  hasDnsKey,
  storageLines,
  updatedLines,
} from '../../lib/provider-keys';

export default class ProviderKeys extends Command {
  static readonly description =
    'Show which key a provider uses for backups and for DNS: one made for that use, or the key of the whole account. Connect one with `flui provider connect <provider> --for storage` or `--for dns`.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> scaleway',
    '<%= config.bin %> <%= command.id %> scaleway --update-destinations',
    '<%= config.bin %> <%= command.id %> hetzner --remove-dns',
  ];

  static readonly args = {
    provider: Args.string({
      description:
        'Provider whose keys to show, as `flui provider list` names it',
      required: true,
    }),
  };

  static readonly flags = {
    'update-destinations': Flags.boolean({
      description:
        'Give the key in use to the backup destinations that still hold an older one',
      exclusive: ['remove-dns'],
    }),
    'remove-dns': Flags.boolean({
      description: 'Remove the DNS key and go back to the account key',
    }),
    json: Flags.boolean({ description: 'Print the answer as JSON' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ProviderKeys);
    const config = new ConfigStorage();
    const provider = args.provider.toLowerCase();
    const keys = new Keys(
      new ApiClient({
        baseUrl: config.getApiUrlOrThrow(),
        apiKey: config.getApiKeyOrThrow(),
      }),
    );
    try {
      if (flags['update-destinations']) {
        const result = await this.waitFor(
          'Trying the key on each destination…',
          keys.updateDestinations(provider),
        );
        this.show(flags.json, result, updatedLines(result));
        return;
      }
      if (flags['remove-dns']) {
        const result = await this.waitFor(
          'Going back to the account key…',
          keys.removeDns(provider),
        );
        this.show(flags.json, result, dnsLines(result));
        return;
      }
      const [storage, dns] = await Promise.all([
        keys.storage(provider),
        hasDnsKey(provider) ? keys.dns(provider) : undefined,
      ]);
      this.show(flags.json, { storage, dns }, [
        ...storageLines(storage),
        ...(dns ? dnsLines(dns) : []),
      ]);
    } catch (error) {
      this.error(error instanceof Error ? error.message : String(error));
    }
  }

  private async waitFor<T>(text: string, work: Promise<T>): Promise<T> {
    const spinner = ora(text).start();
    try {
      return await work;
    } finally {
      spinner.stop();
    }
  }

  private show(json: boolean, value: unknown, lines: string[]): void {
    if (json) {
      this.log(JSON.stringify(value, null, 2));
      return;
    }
    this.log(['', ...lines.map((l) => `  ${l}`), ''].join('\n'));
  }
}
