import { Command } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import {
  WorkspaceView,
  findWorkspace,
  workspaceArg,
  workspacesTable,
} from '../../lib/workspaces';

export default class WorkspacesStart extends Command {
  static readonly description =
    'Turn a Workspace on. Opening it in the browser does the same.';

  static readonly examples = ['<%= config.bin %> <%= command.id %> Shop'];

  static readonly enableJsonFlag = true;

  static readonly args = workspaceArg;

  async run(): Promise<WorkspaceView> {
    const { args } = await this.parse(WorkspacesStart);
    const { id } = await findWorkspace(args.workspace);
    const workspace = await agentRequestsApi().post<WorkspaceView>(
      `/workspaces/${id}/start`,
    );
    if (!this.jsonEnabled()) this.log(workspacesTable([workspace]));
    return workspace;
  }
}
