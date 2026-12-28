import { Args, Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../../lib/agent-requests';
import {
  WorkspaceJobView,
  defined,
  findJob,
  findWorkspace,
  jobFlags,
  jobsTable,
  workspaceArg,
} from '../../../lib/workspaces';

export default class WorkspacesJobsUpdate extends Command {
  static readonly description =
    'Change a scheduled job. Only what you pass changes, and a run that was about to start is let go.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> Shop "Morning tests" --at "0 8 * * *"',
    '<%= config.bin %> <%= command.id %> Shop "Morning tests" --no-on',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    ...workspaceArg,
    job: Args.string({ description: 'Its name or its ID', required: true }),
  };

  static readonly flags = {
    ...jobFlags,
    name: Flags.string({ description: 'A new name' }),
    command: Flags.string({ description: 'What to run instead' }),
    on: Flags.boolean({
      description: 'Whether it runs at all',
      allowNo: true,
    }),
  };

  async run(): Promise<WorkspaceJobView> {
    const { args, flags } = await this.parse(WorkspacesJobsUpdate);
    const workspace = await findWorkspace(args.workspace);
    const { id } = await findJob(workspace.id, args.job);
    const job = await agentRequestsApi().patch<WorkspaceJobView>(
      `/workspaces/${workspace.id}/jobs/${id}`,
      defined({
        name: flags.name,
        command: flags.command,
        enabled: flags.on,
        schedule: flags.at,
        timezone: flags['time-zone'],
        folder: flags.folder,
        lateMinutes: flags['may-be-late'],
        timeoutMinutes: flags['at-most'],
      }),
    );
    if (!this.jsonEnabled()) this.log(jobsTable([job]));
    return job;
  }
}
