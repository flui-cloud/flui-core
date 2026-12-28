import { Command } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import { WorkspaceView, workspacesTable } from '../../lib/workspaces';

export default class WorkspacesList extends Command {
  static readonly description =
    'Your Workspaces: whether each is on, and when that changes by itself.';

  static readonly examples = ['<%= config.bin %> <%= command.id %>'];

  static readonly enableJsonFlag = true;

  async run(): Promise<WorkspaceView[]> {
    await this.parse(WorkspacesList);
    const rows = await agentRequestsApi().get<WorkspaceView[]>('/workspaces');
    if (!this.jsonEnabled()) {
      this.log(
        rows.length
          ? workspacesTable(rows)
          : 'You have no Workspaces. Make one with `flui workspaces create`.',
      );
    }
    return rows;
  }
}
