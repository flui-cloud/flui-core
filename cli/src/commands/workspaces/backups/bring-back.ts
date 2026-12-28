import { Args, Command } from '@oclif/core';
import { agentRequestsApi } from '../../../lib/agent-requests';
import {
  WorkspaceBackupView,
  findWorkspace,
  workspaceArg,
} from '../../../lib/workspaces';

export default class WorkspacesBackupsBringBack extends Command {
  static readonly description =
    'Bring a backup back into a new folder of a Workspace, also one made of another or of a deleted one. Nothing there is overwritten.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> Shop 6c97c6b2-eb45-446b-ac6a-ac99a08bc479',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    ...workspaceArg,
    backup: Args.string({
      description: 'Its ID from `flui workspaces backups list`',
      required: true,
    }),
  };

  async run(): Promise<WorkspaceBackupView> {
    const { args } = await this.parse(WorkspacesBackupsBringBack);
    const { id } = await findWorkspace(args.workspace);
    const backup = await agentRequestsApi().post<WorkspaceBackupView>(
      `/workspaces/${id}/backups/${args.backup}/bring-back`,
    );
    if (!this.jsonEnabled()) {
      this.log(`Its files are on their way to ${backup.broughtBackTo}.`);
    }
    return backup;
  }
}
