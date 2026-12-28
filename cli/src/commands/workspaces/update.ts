import { Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import {
  WorkspaceView,
  findWorkspace,
  settingFlags,
  settingsOf,
  workspaceArg,
  workspacesTable,
} from '../../lib/workspaces';

export default class WorkspacesUpdate extends Command {
  static readonly description =
    'Change a Workspace. Only what you pass changes; --project replaces the whole list.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> Shop --off-after 120',
    '<%= config.bin %> <%= command.id %> Shop --keep-on',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = workspaceArg;

  static readonly flags = {
    ...settingFlags,
    name: Flags.string({ description: 'A new name' }),
    'no-projects': Flags.boolean({
      description: 'Take away what its agents may see through Flui',
      exclusive: ['project'],
    }),
  };

  async run(): Promise<WorkspaceView> {
    const { args, flags } = await this.parse(WorkspacesUpdate);
    const { id } = await findWorkspace(args.workspace);
    const workspace = await agentRequestsApi().patch<WorkspaceView>(
      `/workspaces/${id}`,
      {
        name: flags.name,
        ...(await settingsOf(flags)),
        ...(flags['no-projects'] ? { projectIds: [] } : {}),
      },
    );
    if (!this.jsonEnabled()) this.log(workspacesTable([workspace]));
    return workspace;
  }
}
