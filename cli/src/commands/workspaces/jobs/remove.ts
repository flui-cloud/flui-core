import { Args, Command } from '@oclif/core';
import { agentRequestsApi } from '../../../lib/agent-requests';
import { findJob, findWorkspace, workspaceArg } from '../../../lib/workspaces';

export default class WorkspacesJobsRemove extends Command {
  static readonly description =
    'Delete a scheduled job and what it recorded. A run under way ends by itself.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> Shop "Morning tests"',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    ...workspaceArg,
    job: Args.string({ description: 'Its name or its ID', required: true }),
  };

  async run(): Promise<{ deleted: string }> {
    const { args } = await this.parse(WorkspacesJobsRemove);
    const workspace = await findWorkspace(args.workspace);
    const { id, name } = await findJob(workspace.id, args.job);
    await agentRequestsApi().delete(`/workspaces/${workspace.id}/jobs/${id}`);
    if (!this.jsonEnabled()) this.log(`${name} is deleted.`);
    return { deleted: id };
  }
}
