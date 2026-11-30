import { Command, Flags } from '@oclif/core';
import { ApiClient } from '../../../lib/api-client';
import { ConfigStorage } from '../../../lib/config-storage';
import { MailIdentityStatus } from '../../../lib/mail-identity';
import { printMailIdentity } from '../../../lib/mail-identity-print';

export default class MailIdentity extends Command {
  static readonly description =
    'Show whether sign-in emails (invitations, verification, password reset) are sent through Flui';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --json',
    '<%= config.bin %> <%= command.id %> --install <install-id>',
  ];

  static readonly flags = {
    install: Flags.string({
      description:
        'An identity install id, from `flui identity installs`; without it, the identity provider that runs Flui',
    }),
    json: Flags.boolean({
      description: 'Print the raw response',
      default: false,
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(MailIdentity);
    const configStorage = new ConfigStorage();
    const apiUrl = configStorage.getApiUrlOrThrow();
    const apiKey = configStorage.getApiKey();
    if (!apiKey) {
      this.error('Not authenticated. Run `flui auth login` first.');
    }

    let status: MailIdentityStatus;
    try {
      status = await new ApiClient({
        baseUrl: apiUrl,
        apiKey,
      }).get<MailIdentityStatus>(
        flags.install
          ? `/mail/identity/installs/${encodeURIComponent(flags.install)}`
          : '/mail/identity',
      );
    } catch (error) {
      this.error((error as Error).message);
    }

    if (flags.json) {
      this.log(JSON.stringify(status, null, 2));
      return;
    }
    printMailIdentity((line) => this.log(line), status);
  }
}
