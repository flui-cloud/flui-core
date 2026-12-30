import { Command, Flags } from '@oclif/core';
import { AccountClient, EmailChoices } from '../../lib/account-client';
import { emailTable } from '../../lib/account-view';

export default class AccountEmails extends Command {
  static readonly description =
    'Choose what you are emailed about. Without a flag it lists it. The Inbox keeps everything.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --off sign-in-attempts',
    '<%= config.bin %> <%= command.id %> --daily sign-in-attempts',
    '<%= config.bin %> <%= command.id %> --on sign-in-attempts',
  ];

  static readonly enableJsonFlag = true;

  static readonly flags = {
    off: Flags.string({
      description: 'Stop being emailed about this',
      exclusive: ['on', 'daily'],
    }),
    daily: Flags.string({
      description: 'Get one email a day with all of this',
      exclusive: ['on', 'off'],
    }),
    on: Flags.string({
      description: 'Be emailed about this as it happens',
      exclusive: ['off', 'daily'],
    }),
  };

  async run(): Promise<EmailChoices> {
    const { flags } = await this.parse(AccountEmails);
    try {
      const account = AccountClient.fromConfig();
      const topic = flags.off ?? flags.daily ?? flags.on;
      let choices = await account.emails();
      if (topic) {
        const known = choices.topics.map((t) => t.topic);
        if (!known.includes(topic)) {
          throw new Error(`Choose one of: ${known.join(', ')}.`);
        }
        const said = flags.daily
          ? { how: 'daily' as const }
          : { on: !!flags.on };
        await account.chooseEmail(topic, said);
        choices = await account.emails();
      }
      if (!this.jsonEnabled()) this.log(emailTable(choices));
      return choices;
    } catch (e) {
      this.error(e instanceof Error ? e.message : String(e), { exit: 1 });
    }
  }
}
