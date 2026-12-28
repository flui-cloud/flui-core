import { Command } from '@oclif/core';
import { agentRequestsApi } from '../../../lib/agent-requests';
import {
  WorkspaceJobView,
  findWorkspace,
  jobsTable,
  workspaceArg,
} from '../../../lib/workspaces';

export default class WorkspacesJobsList extends Command {
  static readonly description = 'The scheduled jobs of a Workspace.';

  static readonly examples = ['<%= config.bin %> <%= command.id %> Shop'];

  static readonly enableJsonFlag = true;

  static readonly args = workspaceArg;

  async run(): Promise<WorkspaceJobView[]> {
    const { args } = await this.parse(WorkspacesJobsList);
    const { id, jobsPaused } = await findWorkspace(args.workspace);
    const jobs = await agentRequestsApi().get<WorkspaceJobView[]>(
      `/workspaces/${id}/jobs`,
    );
    if (!this.jsonEnabled()) {
      this.log(jobs.length ? jobsTable(jobs) : 'It has no scheduled jobs.');
      if (jobsPaused) this.log('\nThey are paused.');
    }
    return jobs;
  }
}
