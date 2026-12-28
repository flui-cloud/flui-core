import { Command } from '@oclif/core';
import { agentRequestsApi } from '../../../lib/agent-requests';
import { WorkspaceBackupView, backupsTable } from '../../../lib/workspaces';

export default class WorkspacesBackupsList extends Command {
  static readonly description =
    'The backups of your Workspaces, those of deleted ones included.';

  static readonly examples = ['<%= config.bin %> <%= command.id %>'];

  static readonly enableJsonFlag = true;

  async run(): Promise<WorkspaceBackupView[]> {
    await this.parse(WorkspacesBackupsList);
    const rows = await agentRequestsApi().get<WorkspaceBackupView[]>(
      '/workspaces/backups',
    );
    if (!this.jsonEnabled()) {
      this.log(rows.length ? backupsTable(rows) : 'There are no backups yet.');
    }
    return rows;
  }
}
