import { Args, Command, Flags } from '@oclif/core';
import { AccountClient } from '../../lib/account-client';

export default class AccountSignOut extends Command {
  static readonly description =
    'Sign a browser out of the dashboard, for example on a phone you lost. API keys keep working.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> 3f0c2a51-7c1b-4a55-9b53-0d2f6a1f6c11',
    '<%= config.bin %> <%= command.id %> --all',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    id: Args.string({
      description: 'The browser, from `flui account sessions`',
    }),
  };

  static readonly flags = {
    all: Flags.boolean({ description: 'Every browser signed in as you' }),
    profile: Flags.string({
      description:
        'Profile to read the credential from (default: active profile)',
    }),
  };

  async run(): Promise<{ ended: number }> {
    const { args, flags } = await this.parse(AccountSignOut);
    if (!!args.id === flags.all) {
      this.error('Name one browser, or use --all.', { exit: 2 });
    }
    try {
      const done = await AccountClient.fromConfig(flags.profile).signOut(
        args.id,
      );
      if (!this.jsonEnabled()) {
        this.log(
          done.ended === 1
            ? '1 browser signed out.'
            : `${done.ended} browsers signed out.`,
        );
      }
      return done;
    } catch (e) {
      this.error(e instanceof Error ? e.message : String(e), { exit: 1 });
    }
  }
}
