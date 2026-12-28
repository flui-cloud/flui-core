import { Args, Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import {
  OperatorView,
  findOperator,
  operatorBody,
  operatorFlags,
  operatorsTable,
} from '../../lib/operators';

export default class OperatorsUpdate extends Command {
  static readonly description =
    'Change an Operator. A list you pass replaces the one it has. Changing what it reaches or may ask for withdraws what it is waiting for.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> "Shop on call" --may restart --may rollback',
    '<%= config.bin %> <%= command.id %> "Shop on call" --looks-only',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    operator: Args.string({
      description: 'Its name, or its ID from `flui operators list`',
      required: true,
    }),
  };

  static readonly flags = {
    ...operatorFlags,
    name: Flags.string({ description: 'A new name' }),
    'looks-only': Flags.boolean({
      description: 'It may not ask for any change',
      exclusive: ['may'],
    }),
    'only-when-asked': Flags.boolean({
      description: 'It no longer starts by itself',
      exclusive: ['on'],
    }),
  };

  async run(): Promise<OperatorView> {
    const { args, flags } = await this.parse(OperatorsUpdate);
    const { id } = await findOperator(args.operator);
    const body = {
      ...(await operatorBody(flags)),
      ...(flags.name ? { name: flags.name } : {}),
      ...(flags['looks-only'] ? { actions: [] } : {}),
      ...(flags['only-when-asked'] ? { watches: [] } : {}),
    };
    if (!Object.keys(body).length) this.error('Say what to change.');
    const operator = await agentRequestsApi().patch<OperatorView>(
      `/operators/${id}`,
      body,
    );
    if (!this.jsonEnabled()) this.log(operatorsTable([operator]));
    return operator;
  }
}
