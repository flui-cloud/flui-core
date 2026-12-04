import { Command, Flags } from '@oclif/core';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import type { SecurityOverview } from 'src/modules/security/security-overview.core';
import { overviewText } from 'src/modules/security/security-overview.text';

export default class EnvSecurity extends Command {
  static readonly description =
    'Where the installation stands on security, the same reading as the Security page: exposure (what runs with an exploited or critical vulnerability, and who it waits on), nodes (security updates, reboots against the maintenance window, K3s against the release) and runtime detection, with the infrastructure section; access (what your agents are granted permanently, requests waiting, temporary grants, and sign-ins to the nodes without a Flui certificate or from an address nobody marked as known), with the access section. A cluster that cannot be read is named, never counted as clean.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --check',
    '<%= config.bin %> <%= command.id %> --known 3f6c2b8e-1d4a-4f7e-9c0b-5a2d8e1f7b34',
    '<%= config.bin %> <%= command.id %> --json',
  ];

  static readonly flags = {
    check: Flags.boolean({
      description:
        'Re-read the vulnerability file now, bypassing the cache (needs the infrastructure section)',
    }),
    known: Flags.string({
      description:
        'Mark a sign-in address as known, by the id the overview lists after it; closes its alert (needs full access to the access section)',
    }),
    json: Flags.boolean({ description: 'Print the overview as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(EnvSecurity);
    const config = new ConfigStorage();
    const api = new ApiClient({
      baseUrl: config.getApiUrlOrThrow(),
      apiKey: config.getApiKeyOrThrow(),
    });
    if (flags.known) {
      const marked = await api.post<{ address: string }>(
        `/security/access/addresses/${encodeURIComponent(flags.known)}/known`,
        {},
      );
      if (!flags.json) this.log(`${marked.address} is known now.\n`);
    }
    const overview = flags.check
      ? await api.post<SecurityOverview>('/security/overview/check', {})
      : await api.get<SecurityOverview>('/security/overview');
    this.log(
      flags.json ? JSON.stringify(overview, null, 2) : overviewText(overview),
    );
  }
}
