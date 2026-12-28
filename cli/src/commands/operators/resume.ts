import { Args, Command } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import { OperatorView, findOperator } from '../../lib/operators';

export default class OperatorsResume extends Command {
  static readonly description =
    'Let a suspended Operator work again. It looks at what happens from now on, not at what it missed.';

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
    const { args } = await this.parse(OperatorsResume);
    const { id } = await findOperator(args.operator);
    const operator = await agentRequestsApi().post<OperatorView>(
      `/operators/${id}/resume`,
      {},
    );
    if (!this.jsonEnabled()) this.log(`${operator.name} is on watch.`);
    return operator;
  }
}
