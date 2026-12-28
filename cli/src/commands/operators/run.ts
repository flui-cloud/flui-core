import { Args, Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import { OperatorRunView, findOperator } from '../../lib/operators';
import { resolveAppOnAnyCluster } from '../../lib/resolve-app';

export default class OperatorsRun extends Command {
  static readonly description =
    'Have an Operator look at one of its applications now.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> "Shop on call" --app shop --ask "Why is it slow since this morning?"',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    operator: Args.string({
      description: 'Its name, or its ID from `flui operators list`',
      required: true,
    }),
  };

  static readonly flags = {
    app: Flags.string({
      description: 'The application, by name or ID',
      required: true,
    }),
    ask: Flags.string({ description: 'What you want it to look into' }),
  };

  async run(): Promise<OperatorRunView> {
    const { args, flags } = await this.parse(OperatorsRun);
    const { id } = await findOperator(args.operator);
    const app = await resolveAppOnAnyCluster(flags.app);
    const run = await agentRequestsApi().post<OperatorRunView>(
      `/operators/${id}/run`,
      { applicationId: app.id, question: flags.ask },
    );
    if (!this.jsonEnabled()) {
      this.log(`${run.operatorName} is on it. See what it finds with:`);
      this.log(`  flui operators runs ${run.id}`);
    }
    return run;
  }
}
