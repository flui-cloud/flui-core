import { Args } from '@oclif/core';
import { withOneMore } from '../../../lib/change-name-servers';
import {
  NameServersCommand,
  changeFlags,
} from '../../../lib/name-servers-command';

export default class DnsResolversAdd extends NameServersCommand {
  static readonly description =
    'Add a name server to a cluster, after the ones it uses. It is tried from every server first, then the servers change one at a time. At most three.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> 9.9.9.10 --cluster production',
    '<%= config.bin %> <%= command.id %> 10.0.0.53 --cluster production --yes',
  ];

  static readonly args = {
    address: Args.string({
      description: 'IPv4 address of the name server',
      required: true,
    }),
  };

  static readonly flags = changeFlags;

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DnsResolversAdd);
    await this.changeTo(flags, (view) => withOneMore(view, args.address));
  }
}
