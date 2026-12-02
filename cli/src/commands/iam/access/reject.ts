import { Args, Command, Flags } from '@oclif/core';
import {
  ACCESS_REQUESTS,
  AccessRequestView,
  accessRequestsApi,
  printAccessRequest,
} from '../../../lib/access-requests';

export default class IamAccessReject extends Command {
  static readonly description =
    'Turn a request down, with a word for whoever asked.';

  static readonly args = {
    id: Args.string({ description: 'Request id', required: true }),
  };

  static readonly flags = {
    note: Flags.string({ description: 'A word for whoever asked' }),
    json: Flags.boolean({ description: 'Print the request as JSON' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(IamAccessReject);
    const body: Record<string, unknown> = {};

    if (flags.note) body.note = flags.note;
    const decided = await accessRequestsApi().post<AccessRequestView>(
      `${ACCESS_REQUESTS}/${args.id}/reject`,
      body,
    );
    if (flags.json) {
      console.log(JSON.stringify(decided, null, 2));
      return;
    }
    printAccessRequest(decided);
  }
}
