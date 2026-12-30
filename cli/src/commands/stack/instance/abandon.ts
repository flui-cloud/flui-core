import { Command } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../../lib/context-banner';
import { confirmByTypingPrompt } from '../../../lib/prompts';
import {
  outputFlag,
  yesFlag,
  instanceArg,
} from '../../../lib/stack-copy-input';
import { remainLines } from '../../../lib/stack-copy-view';
import { projectFlag } from '../../../lib/stack-flags';
import { findInstance, openProject } from '../../../lib/stack-instances';

export default class StackInstanceAbandon extends Command {
  static readonly description =
    'Stop waiting for the removal of a temporary instance that is blocked. For administrators only. What could not be removed stays where it is and keeps using the cluster until somebody removes it by hand; the instance no longer counts in the limits.';
  static readonly examples = ['<%= config.bin %> <%= command.id %> k3x9q2'];
  static readonly args = { instance: instanceArg };
  static readonly flags = {
    project: projectFlag,
    yes: yesFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceAbandon);
    const json = flags.output === 'json';
    if (json && !flags.yes) {
      throw new Error('-o json asks nothing: add --yes.');
    }
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const instance = await findInstance(opened, args.instance);
    if (!json) {
      for (const line of remainLines(instance)) this.log(line);
      this.log(
        chalk.yellow(
          '\n   Flui stops removing this. It stays, and keeps using the cluster until somebody removes it by hand.\n',
        ),
      );
    }
    if (
      !flags.yes &&
      !(await confirmByTypingPrompt(
        `   To give up its removal, type ${chalk.bold(instance.code)}`,
        instance.code,
      ))
    ) {
      this.log('\n   Nothing changed.\n');
      return;
    }
    const now = await opened.copies.abandon(opened.project.id, instance.id);
    if (json) {
      this.log(JSON.stringify(now, null, 2));
      return;
    }
    this.log(`\n   The removal of ${now.name} was given up.`);
    for (const line of remainLines(now)) this.log(line);
    this.log('');
  }
}
