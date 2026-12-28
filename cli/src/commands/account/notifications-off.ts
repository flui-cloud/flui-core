import { Args, Command, Flags } from '@oclif/core';
import { AccountClient } from '../../lib/account-client';

export default class AccountNotificationsOff extends Command {
  static readonly description =
    'Stop notifications on one of your browsers, without signing it out. They are turned on from the browser itself.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> 3f0c2a51-7c1b-4a55-9b53-0d2f6a1f6c11',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    id: Args.string({
      description: 'The browser, from `flui account sessions`',
      required: true,
    }),
  };

  static readonly flags = {
    profile: Flags.string({
      description:
        'Profile to read the credential from (default: active profile)',
    }),
  };

  async run(): Promise<{ notifications: false }> {
    const { args, flags } = await this.parse(AccountNotificationsOff);
    try {
      await AccountClient.fromConfig(flags.profile).notificationsOff(args.id);
      if (!this.jsonEnabled()) {
        this.log('Notifications are off on that browser.');
      }
      return { notifications: false };
    } catch (e) {
      this.error(e instanceof Error ? e.message : String(e), { exit: 1 });
    }
  }
}
