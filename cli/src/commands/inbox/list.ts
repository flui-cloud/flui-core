import { Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import { InboxView, inboxSummary, inboxTable } from '../../lib/inbox';

export default class InboxList extends Command {
  static readonly description =
    'What you have to know or answer: requests of your agents, how operations ended, scheduled runs that failed, alerts. The same list as in the dashboard.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --waiting',
    '<%= config.bin %> <%= command.id %> --archived',
  ];

  static readonly enableJsonFlag = true;

  static readonly flags = {
    waiting: Flags.boolean({
      description: 'Only what still needs your answer, archived or not',
      exclusive: ['archived'],
    }),
    archived: Flags.boolean({ description: 'What you archived' }),
  };

  async run(): Promise<InboxView> {
    const { flags } = await this.parse(InboxList);
    let view = 'inbox';
    if (flags.waiting) view = 'waiting';
    if (flags.archived) view = 'archived';
    const inbox = await agentRequestsApi().get<InboxView>(
      `/inbox?view=${view}`,
    );
    if (!this.jsonEnabled()) {
      this.log(inbox.items.length ? inboxTable(inbox.items) : 'Nothing here.');
      this.log('');
      this.log(inboxSummary(inbox));
    }
    return inbox;
  }
}
