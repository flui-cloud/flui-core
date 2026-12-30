import { Command } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import { instanceArg, outputFlag } from '../../../lib/stack-copy-input';
import { addressKeyLines } from '../../../lib/stack-copy-view';
import { projectFlag } from '../../../lib/stack-flags';
import { findInstance, openProject } from '../../../lib/stack-instances';

export default class StackInstanceAccess extends Command {
  static readonly description =
    'What a test or a script sends to get past the sign-in of the addresses of a temporary instance: for each address, a cookie that opens that address only, for eight hours at most. Whoever has it enters as you there, so keep it out of logs. One open to anybody needs none.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> k3x9q2',
    '<%= config.bin %> <%= command.id %> checkout-42 -o json',
  ];
  static readonly args = { instance: instanceArg };
  static readonly flags = { project: projectFlag, output: outputFlag };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceAccess);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const { id } = await findInstance(opened, args.instance);
    const { keys } = await opened.copies.addressKeys(opened.project.id, id);
    if (json) {
      this.log(JSON.stringify({ keys }, null, 2));
      return;
    }
    for (const line of addressKeyLines(keys)) this.log(line);
    this.log('');
  }
}
