import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../lib/context-banner';
import { StackClient } from '../../lib/stack-client';
import { projectFlag } from '../../lib/stack-flags';
import { findSavedStack } from '../../lib/stack-refs';

export default class StackRename extends Command {
  static readonly description =
    'Give a stack a new name. Its short name and its applications do not change.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop "Web shop"',
  ];
  static readonly args = {
    stack: Args.string({
      description: 'Stack name, short name or id',
      required: true,
    }),
    name: Args.string({ description: 'New name', required: true }),
  };
  static readonly flags = {
    project: projectFlag,
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackRename);
    if (!flags.json) printContextBanner();
    const client = StackClient.fromConfig();
    const project = await client.project(flags.project);
    const { id } = findSavedStack(await client.list(project.id), args.stack);
    const stack = await client.rename(project.id, id, args.name);
    if (flags.json) {
      this.log(JSON.stringify(stack, null, 2));
      return;
    }
    this.log(
      `\n   Renamed to ${chalk.bold(stack.name)}  ${chalk.dim(stack.slug)}\n`,
    );
  }
}
