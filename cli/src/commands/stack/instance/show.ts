import { Command } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import { instanceArg, outputFlag } from '../../../lib/stack-copy-input';
import { instanceLines } from '../../../lib/stack-copy-view';
import { projectFlag } from '../../../lib/stack-flags';
import {
  findInstance,
  nextStep,
  openProject,
} from '../../../lib/stack-instances';

export default class StackInstanceShow extends Command {
  static readonly description =
    'One temporary instance: its state, its end, its addresses, its components and what went wrong, if anything did.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> k3x9q2',
    '<%= config.bin %> <%= command.id %> checkout-42 -o json',
  ];
  static readonly args = { instance: instanceArg };
  static readonly flags = { project: projectFlag, output: outputFlag };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceShow);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const { id } = await findInstance(opened, args.instance);
    const instance = await opened.copies.get(opened.project.id, id);
    if (json) {
      this.log(JSON.stringify(instance, null, 2));
      return;
    }
    for (const line of instanceLines(instance)) this.log(line);
    const next = nextStep(opened, instance);
    if (next) this.log(`\n${next}`);
    this.log('');
  }
}
