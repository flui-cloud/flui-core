import { Command, Flags } from '@oclif/core';
import { AccountClient, SignedInBrowser } from '../../lib/account-client';
import { browserTable } from '../../lib/account-view';

export default class AccountSessions extends Command {
  static readonly description =
    'List the browsers signed in to your account. Sign one out with `flui account sign-out`.';

  static readonly examples = ['<%= config.bin %> <%= command.id %>'];

  static readonly enableJsonFlag = true;

  static readonly flags = {
    profile: Flags.string({
      description:
        'Profile to read the credential from (default: active profile)',
    }),
  };

  async run(): Promise<SignedInBrowser[]> {
    const { flags } = await this.parse(AccountSessions);
    try {
      const browsers = await AccountClient.fromConfig(flags.profile).sessions();
      if (!this.jsonEnabled()) {
        this.log(
          browsers.length ? browserTable(browsers) : 'No browser is signed in.',
        );
      }
      return browsers;
    } catch (e) {
      this.error(e instanceof Error ? e.message : String(e), { exit: 1 });
    }
  }
}
