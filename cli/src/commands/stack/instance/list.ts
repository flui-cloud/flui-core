import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../../lib/context-banner';
import { outputFlag } from '../../../lib/stack-copy-input';
import { instanceListLines } from '../../../lib/stack-copy-view';
import { projectFlag } from '../../../lib/stack-flags';
import { instancesOf, openProject } from '../../../lib/stack-instances';

export default class StackInstanceList extends Command {
  static readonly description =
    'Temporary instances of a stack, or of every stack of a project: their state, when they go away and where they answer.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> shop --all',
    '<%= config.bin %> <%= command.id %> --project web-team -o json',
  ];
  static readonly args = {
    stack: Args.string({
      description:
        'Stack name, short name or id (default: every stack of the project)',
    }),
  };
  static readonly flags = {
    project: projectFlag,
    all: Flags.boolean({
      default: false,
      description: 'Also those already removed',
    }),
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceList);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const instances = await instancesOf(opened, args.stack, flags.all);
    if (json) {
      this.log(JSON.stringify(instances, null, 2));
      return;
    }
    if (!instances.length) {
      this.log(
        chalk.yellow(
          '\n   No temporary instances. Make one with: flui stack instance create <stack>\n',
        ),
      );
      return;
    }
    this.log('');
    for (const line of instanceListLines(instances)) this.log(line);
    this.log('');
  }
}
