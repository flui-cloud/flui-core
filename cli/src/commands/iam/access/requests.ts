import { Command, Flags } from '@oclif/core';
import {
  ACCESS_REQUESTS,
  AccessRequestView,
  accessRequestsApi,
  printAccessRequest,
} from '../../../lib/access-requests';

export default class IamAccessRequests extends Command {
  static readonly description =
    'List requests to reach data: every one if you may answer them, your own otherwise.';

  static readonly flags = {
    pending: Flags.boolean({
      description: 'Only the ones waiting for an answer',
    }),
    json: Flags.boolean({ description: 'Print the requests as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(IamAccessRequests);
    const all =
      await accessRequestsApi().get<AccessRequestView[]>(ACCESS_REQUESTS);
    const shown = flags.pending
      ? all.filter((r) => r.status === 'pending')
      : all;
    if (flags.json) {
      console.log(JSON.stringify(shown, null, 2));
      return;
    }
    if (shown.length === 0) console.log('No requests.');
    for (const r of shown) printAccessRequest(r);
  }
}
