import { Command } from '@oclif/core';
import { agentRequestsApi } from '../../../lib/agent-requests';
import {
  WorkspaceBackupView,
  backupsTable,
  findWorkspace,
  workspaceArg,
} from '../../../lib/workspaces';

export default class WorkspacesBackupsTake extends Command {
  static readonly description =
    'Back up the files of a Workspace now. Its tools and their sign-ins are never included.';

  static readonly examples = ['<%= config.bin %> <%= command.id %> Shop'];

  static readonly enableJsonFlag = true;

  static readonly args = workspaceArg;

  async run(): Promise<WorkspaceBackupView> {
    const { args } = await this.parse(WorkspacesBackupsTake);
    const { id } = await findWorkspace(args.workspace);
    const backup = await agentRequestsApi().post<WorkspaceBackupView>(
      `/workspaces/${id}/backups`,
    );
    if (!this.jsonEnabled()) this.log(backupsTable([backup]));
    return backup;
  }
}
