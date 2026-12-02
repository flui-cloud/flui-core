import { Command, Flags } from '@oclif/core';
import {
  ACCESS_REQUESTS,
  AccessRequestView,
  accessRequestsApi,
  printAccessRequest,
  requestMinutes,
} from '../../../lib/access-requests';

export default class IamAccessRequest extends Command {
  static readonly description =
    'Ask to reach the data of an application, a project or a cluster for a while, ' +
    'with a reason. Whoever runs the installation is told and approves or turns it ' +
    'down; an approval gives you read access to that data until it ends on its own.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> --app shop-api --for 2h --reason "Checkout fails with a database error"',
    '<%= config.bin %> <%= command.id %> --cluster prod --for 90m --reason "..."',
    '<%= config.bin %> <%= command.id %> --project shop --for 1h --reason "..."',
  ];

  static readonly flags = {
    app: Flags.string({
      description: 'Application slug or id',
      exactlyOne: ['app', 'project', 'cluster'],
    }),
    project: Flags.string({
      description: 'Project slug',
      exactlyOne: ['app', 'project', 'cluster'],
    }),
    cluster: Flags.string({
      description: 'Cluster name or id',
      exactlyOne: ['app', 'project', 'cluster'],
    }),
    for: Flags.string({ description: 'How long: 90m, 2h', required: true }),
    reason: Flags.string({ description: 'Why, in a sentence', required: true }),
    json: Flags.boolean({ description: 'Print the request as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(IamAccessRequest);
    let durationMinutes: number;
    try {
      durationMinutes = requestMinutes(flags.for);
    } catch (error) {
      this.error((error as Error).message, { exit: 1 });
    }
    let scope: Record<string, string | undefined> = {
      kind: 'project',
      slug: flags.project,
    };
    if (flags.app) scope = { kind: 'application', id: flags.app };
    else if (flags.cluster) scope = { kind: 'cluster', id: flags.cluster };
    const created = await accessRequestsApi().post<AccessRequestView>(
      ACCESS_REQUESTS,
      {
        scope,
        reason: flags.reason,
        durationMinutes,
      },
    );
    if (flags.json) {
      console.log(JSON.stringify(created, null, 2));
      return;
    }
    printAccessRequest(created);
    console.log(
      'Whoever runs the installation has been told. `flui iam access requests` shows the answer.',
    );
  }
}
