import { Args, Command, Flags } from '@oclif/core';
import { printContextBanner } from '../../lib/context-banner';
import { StackClient } from '../../lib/stack-client';
import { projectFlag } from '../../lib/stack-flags';
import { findStack } from '../../lib/stack-refs';
import { stackLines } from '../../lib/stack-view';

export default class StackShow extends Command {
  static readonly description =
    'One stack: its components, what it shares, and anything that needs a look, such as an application it uses that is not in it.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop',
    '<%= config.bin %> <%= command.id %> shop --project web-team --json',
  ];
  static readonly args = {
    stack: Args.string({
      description: 'Stack name, short name or id',
      required: true,
    }),
  };
  static readonly flags = {
    project: projectFlag,
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackShow);
    if (!flags.json) printContextBanner();
    const client = StackClient.fromConfig();
    const project = await client.project(flags.project);
    const { id } = findStack(await client.list(project.id), args.stack);
    const stack = await client.get(project.id, id);
    if (flags.json) {
      this.log(JSON.stringify(stack, null, 2));
      return;
    }
    this.log('');
    for (const line of stackLines(stack)) this.log(line);
    this.log('');
  }
}
