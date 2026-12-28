import { Args, Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';

export default class InboxRead extends Command {
  static readonly description = 'Mark items as read, on every device.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> 3f0c2a51-7c1b-4a55-9b53-0d2f6a1f6c11',
    '<%= config.bin %> <%= command.id %> --all',
  ];

  static readonly enableJsonFlag = true;

  static readonly strict = false;

  static readonly args = {
    ids: Args.string({
      description: 'One or more items, from `flui inbox list`',
      required: false,
    }),
  };

  static readonly flags = {
    all: Flags.boolean({ description: 'Everything' }),
  };

  async run(): Promise<{ changed: number }> {
    const { argv, flags } = await this.parse(InboxRead);
    const ids = argv as string[];
    if (ids.length > 0 === flags.all) {
      this.error('Name one or more items, or use --all.', { exit: 2 });
    }
    const done = await agentRequestsApi().post<{ changed: number }>(
      '/inbox/read',
      flags.all ? {} : { ids },
    );
    if (!this.jsonEnabled()) this.log(`${done.changed} marked as read.`);
    return done;
  }
}
