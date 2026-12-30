import { Args, Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../lib/agent-requests';
import { ProblemsView, problemsText } from '../lib/problems';
import { resolveClusterRef } from '../lib/resolve-cluster';
import { CliAppService } from '../lib/services/cli-app.service';

export default class Problems extends Command {
  static readonly description =
    'What is wrong now and why: your applications and, if you manage the infrastructure, servers and clusters. The same list as in the dashboard.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> my-api',
    '<%= config.bin %> <%= command.id %> my-api --all',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    app: Args.string({
      description: 'Application name or slug (default: everything)',
    }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description: 'Only what is on this cluster, by name or ID',
    }),
    all: Flags.boolean({ description: 'Past problems too' }),
  };

  async run(): Promise<ProblemsView> {
    const { args, flags } = await this.parse(Problems);
    const query = new URLSearchParams({ status: flags.all ? 'all' : 'open' });
    let path = '/problems';
    if (args.app) {
      const { id } = await resolveClusterRef(flags.cluster);
      const service = await CliAppService.create(id);
      const app = await service.getAppByName(args.app);
      path = `/applications/${app.id}/problems`;
    } else if (flags.cluster) {
      const { id } = await resolveClusterRef(flags.cluster);
      query.set('clusterId', id);
    }
    const view = await agentRequestsApi().get<ProblemsView>(
      `${path}?${query.toString()}`,
    );
    if (!this.jsonEnabled()) this.log(problemsText(view, flags.all));
    return view;
  }
}
