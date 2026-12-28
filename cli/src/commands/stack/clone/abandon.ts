import { Command } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../../lib/context-banner';
import { confirmByTypingPrompt } from '../../../lib/prompts';
import { copyArg, goneWhenMissing } from '../../../lib/stack-clones';
import { noWaitFlag, outputFlag, yesFlag } from '../../../lib/stack-copy-input';
import { cloneLines, cloneProgress } from '../../../lib/stack-copy-view';
import { projectFlag } from '../../../lib/stack-flags';
import { follow } from '../../../lib/stack-follow';
import { openProject } from '../../../lib/stack-instances';
import { findSavedStack } from '../../../lib/stack-refs';

export default class StackCloneAbandon extends Command {
  static readonly description =
    'Give up a permanent copy that is not finished. Every application, database and volume made for it is deleted, with what was written in it since. The original does not change. A finished copy is an ordinary stack, and its applications are deleted as any other.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> "Shop staging"',
  ];
  static readonly args = { stack: copyArg };
  static readonly flags = {
    project: projectFlag,
    yes: yesFlag,
    'no-wait': noWaitFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackCloneAbandon);
    const json = flags.output === 'json';
    if (json && !flags.yes) {
      throw new Error('-o json asks nothing: add --yes.');
    }
    if (!json) printContextBanner();
    const { stacks, copies, project } = await openProject(flags.project);
    const stack = findSavedStack(await stacks.list(project.id), args.stack);
    if (!json) {
      const now = await copies.cloning(project.id, stack.id);
      if (!now.state) {
        throw new Error(
          `"${stack.name}" is not being made as a copy, so there is nothing to give up.`,
        );
      }
      for (const line of cloneLines(now)) this.log(line);
      this.log(
        chalk.yellow(
          '\n   All of this is deleted, with whatever was written in it since. The original does not change.\n',
        ),
      );
    }
    if (
      !flags.yes &&
      !(await confirmByTypingPrompt(
        `   To give it up, type ${chalk.bold(stack.name)}`,
        stack.name,
      ))
    ) {
      this.log('\n   Nothing changed.\n');
      return;
    }
    const asked = await copies.abandonClone(project.id, stack.id);
    const last = flags['no-wait']
      ? asked
      : await follow(
          () => copies.cloning(project.id, stack.id).catch(goneWhenMissing),
          {
            settled: (c) => c === 'gone',
            say: (c) => (c === 'gone' ? '' : cloneProgress(c)),
          },
          { quiet: json },
        );
    const gone = last === 'gone';
    if (json) {
      this.log(JSON.stringify({ stackId: stack.id, gone }, null, 2));
    } else {
      this.log(
        gone
          ? `\n   ${chalk.bold(stack.name)} is gone.\n`
          : `\n   ${stack.name} is being removed, and that goes on by itself. Follow it with: flui stack clone status ${stack.id} --project ${project.slug}\n`,
      );
    }
    if (!gone && !flags['no-wait']) this.exit(1);
  }
}
