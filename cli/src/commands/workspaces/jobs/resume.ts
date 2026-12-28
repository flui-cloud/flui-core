import { Command } from '@oclif/core';
import { agentRequestsApi } from '../../../lib/agent-requests';
import {
  WorkspaceJobView,
  findWorkspace,
  jobsTable,
  workspaceArg,
} from '../../../lib/workspaces';

export default class WorkspacesJobsResume extends Command {
  static readonly description =
    'Let the scheduled jobs of a Workspace run again, from the next time on.';

  static readonly examples = ['<%= config.bin %> <%= command.id %> Shop'];

  static readonly enableJsonFlag = true;

  static readonly args = workspaceArg;

  async run(): Promise<WorkspaceJobView[]> {
    const { args } = await this.parse(WorkspacesJobsResume);
    const { id } = await findWorkspace(args.workspace);
    const jobs = await agentRequestsApi().post<WorkspaceJobView[]>(
      `/workspaces/${id}/jobs/resume`,
    );
    if (!this.jsonEnabled()) {
      this.log(jobs.length ? jobsTable(jobs) : 'It has no scheduled jobs.');
    }
    return jobs;
  }
}
