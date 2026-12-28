import { Args, Command, Flags } from '@oclif/core';
import { agentRequestsApi } from '../../lib/agent-requests';
import { findOperator } from '../../lib/operators';

export default class OperatorsDelete extends Command {
  static readonly description =
    'Delete an Operator and its runs. The activity log keeps the changes it asked for.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> "Shop on call" --yes',
  ];

  static readonly enableJsonFlag = true;

  static readonly args = {
    operator: Args.string({
      description: 'Its name, or its ID from `flui operators list`',
      required: true,
    }),
  };

  static readonly flags = {
    yes: Flags.boolean({
      description: 'Do not ask for confirmation',
      default: false,
    }),
  };

  async run(): Promise<{ deleted: string }> {
    const { args, flags } = await this.parse(OperatorsDelete);
    const { id, name } = await findOperator(args.operator);
    if (!flags.yes) {
      this.error(
        `This cannot be undone. Run again with --yes to delete ${name}.`,
      );
    }
    await agentRequestsApi().delete(`/operators/${id}`);
    if (!this.jsonEnabled()) this.log(`${name} is deleted.`);
    return { deleted: id };
  }
}
