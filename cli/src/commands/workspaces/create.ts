import { Args, Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import {
  WorkspaceView,
  pick,
  settingFlags,
  settingsOf,
  workspacesTable,
} from '../../lib/workspaces';

interface Options {
  allowed: boolean;
  clusters: Array<{ id: string; name: string; ready: boolean }>;
}

export default class WorkspacesCreate extends Command {
  static readonly description =
    'Set up a Workspace and turn it on: a place of your own on this installation, with files that stay, a terminal in the browser and the coding agents you install.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> "Shop" --project shop',
    '<%= config.bin %> <%= command.id %> "Bench" --size large --off-after 60',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    name: Args.string({ description: 'How you call it', required: true }),
  };

  static readonly flags = {
    ...settingFlags,
    cluster: Flags.string({
      description: 'Where it runs. Left out when there is only one',
    }),
    'files-gb': Flags.integer({ description: 'Room for its files, in GB' }),
  };

  async run(): Promise<WorkspaceView> {
    const { args, flags } = await this.parse(WorkspacesCreate);
    const api = agentRequestsApi();
    const { allowed, clusters } = await api.get<Options>('/workspaces/options');
    if (!allowed) this.error('You cannot have a Workspace here.', { exit: 1 });
    if (!flags.cluster && clusters.length !== 1) {
      const names = clusters.map((c) => c.name).join(', ');
      this.error(
        `Say where it runs with --cluster: ${names || 'none is ready'}.`,
      );
    }
    const cluster = flags.cluster
      ? pick(clusters, flags.cluster, 'cluster', 'flui cluster list')
      : clusters[0];
    const workspace = await api.post<WorkspaceView>('/workspaces', {
      name: args.name,
      clusterId: cluster.id,
      filesGb: flags['files-gb'],
      ...(await settingsOf(flags)),
    });
    if (!this.jsonEnabled()) {
      this.log(workspacesTable([workspace]));
      this.log(`\nOpen it with: flui workspaces open "${workspace.name}"`);
    }
    return workspace;
  }
}
