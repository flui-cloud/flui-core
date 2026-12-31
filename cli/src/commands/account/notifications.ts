import { Command, Flags } from '@oclif/core';
import {
  AccountClient,
  NotificationTopics,
  SOLVED_NEWS,
} from '../../lib/account-client';
import { topicTable } from '../../lib/account-view';

export default class AccountNotifications extends Command {
  static readonly description =
    'Choose what reaches you besides the Inbox, on your devices and by email. Without a flag it lists it. The Inbox keeps everything.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --off certificates',
    '<%= config.bin %> <%= command.id %> --on finished-work',
    '<%= config.bin %> <%= command.id %> --solved email',
  ];

  static readonly enableJsonFlag = true;

  static readonly flags = {
    off: Flags.string({
      description: 'Stop your devices from telling you about this',
      exclusive: ['on'],
    }),
    on: Flags.string({
      description: 'Hear about this on your devices',
      exclusive: ['off'],
    }),
    solved: Flags.option({
      options: SOLVED_NEWS,
      description:
        'How you hear that a problem is over. inbox: only in the Inbox, the default. email: by email. same: by email, and on your devices when the problem rang there',
    })(),
  };

  async run(): Promise<NotificationTopics> {
    const { flags } = await this.parse(AccountNotifications);
    try {
      const account = AccountClient.fromConfig();
      const topic = flags.off ?? flags.on;
      let told = await account.told();
      if (topic) {
        const known = told.topics.map((t) => t.topic);
        if (!known.includes(topic)) {
          throw new Error(`Choose one of: ${known.join(', ')}.`);
        }
        await account.chooseTopic(topic, !!flags.on);
      }
      if (flags.solved) await account.chooseSolved(flags.solved);
      if (topic || flags.solved) told = await account.told();
      if (!this.jsonEnabled()) this.log(topicTable(told));
      return told;
    } catch (e) {
      this.error(e instanceof Error ? e.message : String(e), { exit: 1 });
    }
  }
}
