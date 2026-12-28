import { Command, Flags } from '@oclif/core';
import { openInBrowser } from '../../lib/browser-callback';
import { ConfigStorage } from '../../lib/config-storage';
import { NO_DASHBOARD_URL } from '../../lib/topology/topology-link';
import { findWorkspace, workspaceArg } from '../../lib/workspaces';

export default class WorkspacesOpen extends Command {
  static readonly description =
    'Open the terminal of a Workspace in the browser. It is turned on if it is off.';

  static readonly examples = ['<%= config.bin %> <%= command.id %> Shop'];

  static readonly enableJsonFlag = true;

  static readonly args = workspaceArg;

  static readonly flags = {
    'dashboard-url': Flags.string({ description: 'Where the dashboard is' }),
    print: Flags.boolean({
      description: 'Only print the address',
      default: false,
    }),
  };

  async run(): Promise<{ url: string }> {
    const { args, flags } = await this.parse(WorkspacesOpen);
    const { id } = await findWorkspace(args.workspace);
    const base =
      flags['dashboard-url'] ?? new ConfigStorage().getDashboardUrl();
    if (!base) this.error(NO_DASHBOARD_URL, { exit: 1 });
    const url = new URL(`/workspaces/${id}/terminal`, base).toString();
    if (!this.jsonEnabled()) {
      this.log(url);
      if (!flags.print) openInBrowser(url);
    }
    return { url };
  }
}
