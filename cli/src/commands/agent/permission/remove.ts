import { Args, Command, Flags } from '@oclif/core';
import {
  AGENT_PERMISSIONS,
  agentRequestsApi,
} from '../../../lib/agent-requests';

export default class AgentPermissionRemove extends Command {
  static readonly description =
    'Take a permission back: the agent has to ask again. What is already running goes on unless you pass --stop.';

  static readonly args = {
    id: Args.string({ description: 'The permission', required: true }),
  };

  static readonly flags = {
    stop: Flags.boolean({
      description:
        'Also stop what is running under it, at the next point where stopping is safe',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(AgentPermissionRemove);
    await agentRequestsApi().delete(
      `${AGENT_PERMISSIONS}/${encodeURIComponent(args.id)}${flags.stop ? '?stop=true' : ''}`,
    );
    this.log('Permission removed. The agent asks from now on.');
  }
}
