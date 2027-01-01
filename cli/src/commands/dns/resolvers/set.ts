import { Args } from '@oclif/core';
import {
  PROVIDER_NAME_SERVERS,
  READY_NAME_SERVERS,
} from 'src/modules/infrastructure/clusters/utils/name-servers.core';
import {
  NameServersCommand,
  changeFlags,
} from '../../../lib/name-servers-command';
import { chosenWith } from '../../../lib/name-servers-flag';

export default class DnsResolversSet extends NameServersCommand {
  static readonly description =
    'Choose all the name servers of a cluster at once: ' +
    READY_NAME_SERVERS.map(
      (one) => `"${one.id}" (${one.servers.join(', ')})`,
    ).join(', ') +
    `, "${PROVIDER_NAME_SERVERS}" for the ones the provider gives its servers, or up to three addresses separated by commas.`;

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> quad9-cloudflare --cluster production',
    '<%= config.bin %> <%= command.id %> 10.0.0.53,9.9.9.10 --cluster production',
    '<%= config.bin %> <%= command.id %> provider --cluster production',
  ];

  static readonly args = {
    choice: Args.string({
      description: 'A ready choice, "provider", or addresses',
      required: true,
    }),
  };

  static readonly flags = changeFlags;

  async run(): Promise<void> {
    const { args, flags } = await this.parse(DnsResolversSet);
    await this.changeTo(flags, () => chosenWith(args.choice));
  }
}
