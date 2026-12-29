import { Args, Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import {
  WorkspaceView,
  findWorkspace,
  workspaceArg,
} from '../../lib/workspaces';

export default class WorkspacesClose extends Command {
  static readonly description =
    'Close a terminal of a Workspace, and end what runs in it. Closing its page leaves it running instead.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> Shop claude',
    '<%= config.bin %> <%= command.id %> Shop claude --force',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    ...workspaceArg,
    terminal: Args.string({
      required: true,
      description: 'The name on its tab',
    }),
  };

  static readonly flags = {
    force: Flags.boolean({
      description: 'Even though something is running in it',
      default: false,
    }),
  };

  async run(): Promise<WorkspaceView> {
    const { args, flags } = await this.parse(WorkspacesClose);
    const { id, name } = await findWorkspace(args.workspace);
    const api = agentRequestsApi();
    const { terminals, status } = await api.get<WorkspaceView>(
      `/workspaces/${id}`,
    );
    if (
      status === 'running' &&
      !terminals.some((t) => t.name === args.terminal)
    ) {
      const open = terminals.map((t) => t.name).join(', ');
      this.error(
        `${args.terminal} is not open in ${name}. ${open ? `Open now: ${open}.` : 'Nothing is.'}`,
      );
    }
    const workspace = await api
      .post<WorkspaceView>(
        `/workspaces/${id}/terminals/${encodeURIComponent(args.terminal)}/close`,
        { force: flags.force },
      )
      .catch((error: Error) =>
        this.error(
          error.message.includes('still running')
            ? `${error.message} Add --force to close it anyway.`
            : error.message,
        ),
      );
    if (!this.jsonEnabled()) this.log(`${args.terminal} is closed in ${name}`);
    return workspace;
  }
}
