import { Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import {
  WorkspaceView,
  findWorkspace,
  workspaceArg,
  workspacesTable,
} from '../../lib/workspaces';

export default class WorkspacesStop extends Command {
  static readonly description =
    'Turn a Workspace off. Its files stay, and so do its scheduled jobs: the next one turns it on again.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> Shop',
    '<%= config.bin %> <%= command.id %> Shop --force',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = workspaceArg;

  static readonly flags = {
    force: Flags.boolean({
      description: 'Even though something is running in it',
      default: false,
    }),
  };

  async run(): Promise<WorkspaceView> {
    const { args, flags } = await this.parse(WorkspacesStop);
    const { id } = await findWorkspace(args.workspace);
    const workspace = await agentRequestsApi().post<WorkspaceView>(
      `/workspaces/${id}/stop`,
      { force: flags.force },
    );
    if (!this.jsonEnabled()) this.log(workspacesTable([workspace]));
    return workspace;
  }
}
