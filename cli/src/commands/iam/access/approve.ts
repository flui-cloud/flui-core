import { Args, Command, Flags } from '@oclif/core';
import {
  ACCESS_REQUESTS,
  AccessRequestView,
  accessRequestsApi,
  printAccessRequest,
  requestMinutes,
} from '../../../lib/access-requests';

export default class IamAccessApprove extends Command {
  static readonly description =
    'Approve a request: whoever asked gets read access to that data until it ends on its own. --for shortens it, never lengthens it.';

  static readonly args = {
    id: Args.string({ description: 'Request id', required: true }),
  };

  static readonly flags = {
    for: Flags.string({ description: 'Shorter than asked: 30m, 1h' }),
    note: Flags.string({ description: 'A word for whoever asked' }),
    json: Flags.boolean({ description: 'Print the request as JSON' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(IamAccessApprove);
    const body: Record<string, unknown> = {};
    if (flags.for) {
      try {
        body.durationMinutes = requestMinutes(flags.for);
      } catch (error) {
        this.error((error as Error).message, { exit: 1 });
      }
    }
    if (flags.note) body.note = flags.note;
    const decided = await accessRequestsApi().post<AccessRequestView>(
      `${ACCESS_REQUESTS}/${args.id}/approve`,
      body,
    );
    if (flags.json) {
      console.log(JSON.stringify(decided, null, 2));
      return;
    }
    printAccessRequest(decided);
  }
}
