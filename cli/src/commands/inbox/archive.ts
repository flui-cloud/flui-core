import { Args, Command } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';

export default class InboxArchive extends Command {
  static readonly description =
    'Put items away. A request keeps waiting for your answer: see `flui inbox list --waiting`.';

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
    const { argv } = await this.parse(InboxArchive);
    const ids = argv as string[];
    const done = await agentRequestsApi().post<{ changed: number }>(
      '/inbox/archive',
      { ids },
    );
    if (!this.jsonEnabled()) this.log(`${done.changed} archived.`);
    return done;
  }
}
