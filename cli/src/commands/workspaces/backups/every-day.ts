import { Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../../lib/agent-requests';
import { findWorkspace, pick, workspaceArg } from '../../../lib/workspaces';

export default class WorkspacesBackupsEveryDay extends Command {
  static readonly description =
    'Back up the files of a Workspace every day it is used, or stop doing so.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> Shop --to "Main storage"',
    '<%= config.bin %> <%= command.id %> Shop --off',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = workspaceArg;

  static readonly flags = {
    to: Flags.string({
      description: 'The backup destination, by name or ID',
      exactlyOne: ['to', 'off'],
    }),
    off: Flags.boolean({ description: 'Stop. The backups made so far stay' }),
  };

  async run(): Promise<{ destination: string | null }> {
    const { args, flags } = await this.parse(WorkspacesBackupsEveryDay);
    const api = agentRequestsApi();
    const { id, name } = await findWorkspace(args.workspace);
    const place = flags.to
      ? pick(
          await api.get<Array<{ id: string; name: string }>>(
            '/workspaces/backups/destinations',
          ),
          flags.to,
          'backup destination',
          'flui backup destination list',
        )
      : null;
    await api.put(`/workspaces/${id}/backups/destination`, {
      destinationId: place?.id ?? null,
    });
    if (!this.jsonEnabled()) {
      this.log(
        place
          ? `${name} is backed up to ${place.name} every day it is used.`
          : `${name} is not backed up any more.`,
      );
    }
    return { destination: place?.name ?? null };
  }
}
