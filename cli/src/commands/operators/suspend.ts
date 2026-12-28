import { Args, Command } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import { OperatorView, findOperator } from '../../lib/operators';

export default class OperatorsSuspend extends Command {
  static readonly description =
    'Stop an Operator: nothing new starts, what waits is cancelled, what it asked you for is withdrawn.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> "Shop on call"',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    operator: Args.string({
      description: 'Its name, or its ID from `flui operators list`',
      required: true,
    }),
  };

  async run(): Promise<OperatorView> {
    const { args } = await this.parse(OperatorsSuspend);
    const { id } = await findOperator(args.operator);
    const operator = await agentRequestsApi().post<OperatorView>(
      `/operators/${id}/suspend`,
      {},
    );
    if (!this.jsonEnabled()) this.log(`${operator.name} is suspended.`);
    return operator;
  }
}
