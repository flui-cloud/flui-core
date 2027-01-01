import { Args } from '@oclif/core';
import { withoutOne } from '../../../lib/change-name-servers';
import {
  NameServersCommand,
  changeFlags,
} from '../../../lib/name-servers-command';

export default class DnsResolversRemove extends NameServersCommand {
  static readonly description =
    'Stop using a name server on a cluster. The last one cannot be removed.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> 8.8.8.8 --cluster production',
  ];

  static readonly args = {
    address: Args.string({
      description: 'Address of the name server to stop using',
      required: true,
    }),
  };

  static readonly flags = changeFlags;

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DnsResolversRemove);
    await this.changeTo(flags, (view) => withoutOne(view, args.address));
  }
}
