import { Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import { findWorkspace, workspaceArg } from '../../lib/workspaces';

export default class WorkspacesDelete extends Command {
  static readonly description =
    'Delete a Workspace with its files, its tools and its scheduled jobs. Its backups stay.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> Shop --confirm Shop',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = workspaceArg;

  static readonly flags = {
    confirm: Flags.string({ description: 'Its name, typed again' }),
  };

  async run(): Promise<{ deleted: string }> {
    const { args, flags } = await this.parse(WorkspacesDelete);
    const { id, name } = await findWorkspace(args.workspace);
    if (flags.confirm !== name) {
      this.error(
        `This cannot be undone. Run again with --confirm "${name}" to delete it with its files.`,
      );
    }
    await agentRequestsApi().delete(`/workspaces/${id}`, { name });
    if (!this.jsonEnabled()) this.log(`${name} is being deleted.`);
    return { deleted: id };
  }
}
