import { Args, Command } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';

export default class InboxUnarchive extends Command {
  static readonly description = 'Bring archived items back.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> 3f0c2a51-7c1b-4a55-9b53-0d2f6a1f6c11',
  ];

  static readonly enableJsonFlag = true;

  static readonly strict = false;

  static readonly args = {
    ids: Args.string({
      description: 'One or more items, from `flui inbox list`',
      required: true,
    }),
  };

  async run(): Promise<{ changed: number }> {
    const { argv } = await this.parse(InboxUnarchive);
    const ids = argv as string[];
    const done = await agentRequestsApi().post<{ changed: number }>(
      '/inbox/unarchive',
      { ids },
    );
    if (!this.jsonEnabled()) this.log(`${done.changed} brought back.`);
    return done;
  }
}
