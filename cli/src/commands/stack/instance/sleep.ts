import { Command } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import { confirmPrompt } from '../../../lib/prompts';
import {
  instanceArg,
  outputFlag,
  yesFlag,
} from '../../../lib/stack-copy-input';
import { instanceLines } from '../../../lib/stack-copy-view';
import { projectFlag } from '../../../lib/stack-flags';
import { findInstance, named, openProject } from '../../../lib/stack-instances';

export default class StackInstanceSleep extends Command {
  static readonly description =
    'Put a temporary instance to sleep: its applications and databases stop, and its data and addresses stay. It wakes when somebody who may open it visits one of its addresses, or with "flui stack instance wake". It still goes away at its end.\n\n' +
    'To have it done by itself after some hours without visits, see "flui stack instance limits --sleep-after".';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> k3x9q2',
    '<%= config.bin %> <%= command.id %> checkout-42 --yes -o json',
  ];
  static readonly args = { instance: instanceArg };
  static readonly flags = {
    project: projectFlag,
    yes: yesFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceSleep);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const found = await findInstance(opened, args.instance);
    if (
      !json &&
      !flags.yes &&
      !(await confirmPrompt(
        `Stop everything in ${found.name}? Its data is kept.`,
        false,
      ))
    ) {
      return this.log('\n   Nothing changed.\n');
    }
    const now = await opened.copies.rest(opened.project.id, found.id, 'sleep');
    if (json) return this.log(JSON.stringify(now, null, 2));
    for (const line of instanceLines(now)) this.log(line);
    this.log(
      `\n   Wake it with: flui stack instance wake ${named(opened, now)}\n`,
    );
  }
}
