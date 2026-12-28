import { Args, Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import {
  OperatorRunView,
  findOperator,
  runLines,
  runsTable,
} from '../../lib/operators';

export default class OperatorsRuns extends Command {
  static readonly description =
    'What your Operators looked at, last first. With an ID, one run in full: the problem, what it read, what it thinks, what it asked for and what became of it.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --operator "Shop on call"',
    '<%= config.bin %> <%= command.id %> 3f0c2a51-7c1b-4a55-9b53-0d2f6a1f6c11',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    run: Args.string({ description: 'One run, from this list' }),
  };

  static readonly flags = {
    operator: Flags.string({ description: 'Only the runs of this one' }),
    limit: Flags.integer({ description: 'How many', default: 20, max: 100 }),
  };

  async run(): Promise<OperatorRunView | OperatorRunView[]> {
    const { args, flags } = await this.parse(OperatorsRuns);
    if (args.run) {
      const run = await agentRequestsApi().get<OperatorRunView>(
        `/operators/runs/${encodeURIComponent(args.run)}`,
      );
      if (!this.jsonEnabled()) this.log(runLines(run));
      return run;
    }
    const query = new URLSearchParams({ limit: String(flags.limit) });
    if (flags.operator) {
      query.set('operatorId', (await findOperator(flags.operator)).id);
    }
    const runs = await agentRequestsApi().get<OperatorRunView[]>(
      `/operators/runs?${query}`,
    );
    if (!this.jsonEnabled()) {
      this.log(runs.length ? runsTable(runs) : 'Nothing yet.');
    }
    return runs;
  }
}
