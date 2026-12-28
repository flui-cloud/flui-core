import { Args, Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../../lib/agent-requests';

export default class WorkspacesBackupsDelete extends Command {
  static readonly description = 'Delete one backup of a Workspace for good.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> 6c97c6b2-eb45-446b-ac6a-ac99a08bc479 --yes',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    backup: Args.string({
      description: 'Its ID from `flui workspaces backups list`',
      required: true,
    }),
  };

  static readonly flags = {
    yes: Flags.boolean({
      description: 'Do not ask for confirmation',
      default: false,
    }),
  };

  async run(): Promise<{ deleted: string }> {
    const { args, flags } = await this.parse(WorkspacesBackupsDelete);
    if (!flags.yes) {
      this.error('This cannot be undone. Run again with --yes to delete it.');
    }
    await agentRequestsApi().delete(`/workspaces/backups/${args.backup}`);
    if (!this.jsonEnabled()) this.log('The backup is deleted.');
    return { deleted: args.backup };
  }
}
