import { Command, Flags } from '@oclif/core';
import {
  AGENT_PERMISSIONS,
  AgentPermissionView,
  agentRequestsApi,
  permissionTable,
} from '../../../lib/agent-requests';

export default class AgentPermissionList extends Command {
  static readonly description =
    'What your agents may do without asking again, because you answered Always';

  static readonly flags = {
    json: Flags.boolean({ description: 'Print the permissions as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(AgentPermissionList);
    const permissions = (
      await agentRequestsApi().get<AgentPermissionView[]>(AGENT_PERMISSIONS)
    ).filter((p) => !p.revokedAt);
    if (flags.json) {
      this.log(JSON.stringify(permissions, null, 2));
      return;
    }
    this.log(
      permissions.length
        ? permissionTable(permissions)
        : 'Your agents ask every time.',
    );
  }
}
