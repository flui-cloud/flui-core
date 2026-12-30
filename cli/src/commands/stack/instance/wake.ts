import { Command } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import {
  instanceArg,
  noWaitFlag,
  outputFlag,
} from '../../../lib/stack-copy-input';
import { projectFlag } from '../../../lib/stack-flags';
import {
  findInstance,
  openProject,
  tellHowItEnds,
} from '../../../lib/stack-instances';

export default class StackInstanceWake extends Command {
  static readonly description =
    'Start a temporary instance that is asleep again, on the data it had. Without room on its cluster it stays asleep, and says why.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> k3x9q2',
    '<%= config.bin %> <%= command.id %> checkout-42 --no-wait -o json',
  ];
  static readonly args = { instance: instanceArg };
  static readonly flags = {
    project: projectFlag,
    'no-wait': noWaitFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceWake);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const { id } = await findInstance(opened, args.instance);
    await opened.copies.rest(opened.project.id, id, 'wake');
    const ok = await tellHowItEnds(
      opened,
      id,
      { json, wait: !flags['no-wait'] },
      (line) => this.log(line),
    );
    if (!ok) this.exit(1);
  }
}
