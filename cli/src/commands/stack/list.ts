import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../lib/context-banner';
import { StackClient } from '../../lib/stack-client';
import { projectFlag } from '../../lib/stack-flags';
import { stackListLines } from '../../lib/stack-view';

export default class StackList extends Command {
  static readonly description =
    'Stacks of a project: applications that belong together. An application or an install nobody has grouped is listed too, as not saved.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --project web-team',
  ];
  static readonly flags = {
    project: projectFlag,
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(StackList);
    if (!flags.json) printContextBanner();
    const client = StackClient.fromConfig();
    const project = await client.project(flags.project);
    const stacks = await client.list(project.id);
    if (flags.json) {
      this.log(JSON.stringify(stacks, null, 2));
      return;
    }
    if (stacks.length === 0) {
      this.log(chalk.yellow(`\n   No applications in ${project.name} yet.\n`));
      return;
    }
    this.log(`\n   ${chalk.bold(project.name)}\n`);
    for (const line of stackListLines(stacks)) this.log(line);
    this.log('');
  }
}
