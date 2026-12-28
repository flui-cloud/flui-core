import { Args, Command } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import {
  OperatorView,
  operatorBody,
  operatorFlags,
  operatorsTable,
} from '../../lib/operators';

export default class OperatorsCreate extends Command {
  static readonly description =
    'Set up an Operator: it looks at a problem by itself, tells you what it found, and asks you before it changes anything.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> "Shop on call" --app shop --on crash --on alert --may restart',
    '<%= config.bin %> <%= command.id %> "Second pair of eyes" --project web --notes "The checkout matters most"',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    name: Args.string({ description: 'How you call it', required: true }),
  };

  static readonly flags = operatorFlags;

  async run(): Promise<OperatorView> {
    const { args, flags } = await this.parse(OperatorsCreate);
    const operator = await agentRequestsApi().post<OperatorView>('/operators', {
      name: args.name,
      ...(await operatorBody(flags)),
    });
    if (!this.jsonEnabled()) this.log(operatorsTable([operator]));
    return operator;
  }
}
