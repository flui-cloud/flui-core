import { Args, Command } from '@oclif/core';
import { agentRequestsApi } from '../../../lib/agent-requests';
import {
  WorkspaceJobView,
  defined,
  findWorkspace,
  jobFlags,
  jobsTable,
  workspaceArg,
} from '../../../lib/workspaces';

export default class WorkspacesJobsAdd extends Command {
  static readonly description =
    'Run a command in a Workspace at a set time. Flui turns the Workspace on a little before, and off again when nobody uses it.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> Shop "Morning tests" "npm test" --at "0 9 * * 1-5" --folder /work/shop',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    ...workspaceArg,
    name: Args.string({ description: 'How you call the job', required: true }),
    command: Args.string({
      description: 'What to run, as typed in a terminal',
      required: true,
    }),
  };

  static readonly flags = {
    ...jobFlags,
    at: { ...jobFlags.at, required: true },
  };

  async run(): Promise<WorkspaceJobView> {
    const { args, flags } = await this.parse(WorkspacesJobsAdd);
    const { id } = await findWorkspace(args.workspace);
    const job = await agentRequestsApi().post<WorkspaceJobView>(
      `/workspaces/${id}/jobs`,
      defined({
        name: args.name,
        command: args.command,
        schedule: flags.at,
        timezone:
          flags['time-zone'] ??
          Intl.DateTimeFormat().resolvedOptions().timeZone,
        folder: flags.folder,
        lateMinutes: flags['may-be-late'],
        timeoutMinutes: flags['at-most'],
      }),
    );
    if (!this.jsonEnabled()) this.log(jobsTable([job]));
    return job;
  }
}
