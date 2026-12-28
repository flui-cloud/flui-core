import { Command } from '@oclif/core';
import { agentRequestsApi } from '../../../lib/agent-requests';
import {
  WorkspaceJobRunView,
  findWorkspace,
  runsTable,
  workspaceArg,
} from '../../../lib/workspaces';

export default class WorkspacesJobsRuns extends Command {
  static readonly description =
    'What the scheduled jobs of a Workspace did, last first.';

  static readonly examples = ['<%= config.bin %> <%= command.id %> Shop'];

  static readonly enableJsonFlag = true;

  static readonly args = workspaceArg;

  async run(): Promise<WorkspaceJobRunView[]> {
    const { args } = await this.parse(WorkspacesJobsRuns);
    const { id } = await findWorkspace(args.workspace);
    const runs = await agentRequestsApi().get<WorkspaceJobRunView[]>(
      `/workspaces/${id}/jobs/runs`,
    );
    if (!this.jsonEnabled()) {
      this.log(runs.length ? runsTable(runs) : 'Nothing has run yet.');
    }
    return runs;
  }
}
