import { Args, Command, Flags } from '@oclif/core';
import {
  ACCESS_REQUESTS,
  AccessRequestView,
  accessRequestsApi,
  printAccessRequest,
} from '../../../lib/access-requests';

export default class IamAccessWithdraw extends Command {
  static readonly description =
    'Withdraw your own request before it is answered.';

  static readonly args = {
    id: Args.string({ description: 'Request id', required: true }),
  };

  static readonly flags = {
    json: Flags.boolean({ description: 'Print the request as JSON' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(IamAccessWithdraw);
    const body: Record<string, unknown> = {};
    const decided = await accessRequestsApi().post<AccessRequestView>(
      `${ACCESS_REQUESTS}/${args.id}/withdraw`,
      body,
    );
    if (flags.json) {
      console.log(JSON.stringify(decided, null, 2));
      return;
    }
    printAccessRequest(decided);
  }
}
