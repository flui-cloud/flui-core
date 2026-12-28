import { Command, Flags } from '@oclif/core';
import {
  AGENT_REQUESTS,
  AgentRequestView,
  agentRequestsApi,
  requestTable,
} from '../../lib/agent-requests';

export default class AgentRequests extends Command {
  static readonly description =
    'What your agents asked to do, your answer, and what came of it. You answer in the dashboard.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --open',
  ];

  static readonly flags = {
    open: Flags.boolean({
      description: 'Only the ones waiting for an answer',
    }),
    json: Flags.boolean({ description: 'Print the requests as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(AgentRequests);
    const all =
      await agentRequestsApi().get<AgentRequestView[]>(AGENT_REQUESTS);
    const shown = flags.open ? all.filter((r) => r.open) : all;
    if (flags.json) {
      this.log(JSON.stringify(shown, null, 2));
      return;
    }
    this.log(shown.length ? requestTable(shown) : 'No requests.');
  }
}
