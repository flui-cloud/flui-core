import { Command } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import { OperatorView, operatorsTable } from '../../lib/operators';

export default class OperatorsList extends Command {
  static readonly description =
    'Your Operators: what each looks after, what it may ask for, what it used today.';

  static readonly examples = ['<%= config.bin %> <%= command.id %>'];

  static readonly enableJsonFlag = true;

  async run(): Promise<OperatorView[]> {
    await this.parse(OperatorsList);
    const operators =
      await agentRequestsApi().get<OperatorView[]>('/operators');
    if (!this.jsonEnabled()) {
      this.log(
        operators.length
          ? operatorsTable(operators)
          : 'You have no Operators. Make one with `flui operators create`.',
      );
    }
    return operators;
  }
}
