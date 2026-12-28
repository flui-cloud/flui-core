import { Args, Command, Flags } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import {
  nextDefaults,
  settingsFlags,
} from '../../../lib/instance-settings-input';
import { defaultsLines } from '../../../lib/instance-settings-view';
import { confirmPrompt } from '../../../lib/prompts';
import { outputFlag, yesFlag } from '../../../lib/stack-copy-input';
import { projectFlag } from '../../../lib/stack-flags';
import { openProject } from '../../../lib/stack-instances';
import { findSavedStack } from '../../../lib/stack-refs';

export default class StackInstanceDefaults extends Command {
  static readonly description =
    'What the temporary instances of a stack start from when nobody says otherwise: how long they last, what they reach, and whether their addresses ask for a sign-in. Without other flags it shows it. What is not said stays as it is.\n\n' +
    'It counts for the instances made from then on, those of pull requests included, and not for the ones there are.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop',
    '<%= config.bin %> <%= command.id %> shop --for 12h --network closed',
    '<%= config.bin %> <%= command.id %> shop --network listed --allow 198.51.100.7:5432',
    '<%= config.bin %> <%= command.id %> shop --reset network',
  ];
  static readonly args = {
    stack: Args.string({
      description: 'Stack name, short name or id',
      required: true,
    }),
  };
  static readonly flags = {
    project: projectFlag,
    for: Flags.string({
      description: 'How long they last, in hours or days: 12h, 3d',
    }),
    ...settingsFlags,
    reset: Flags.string({
      multiple: true,
      options: ['for', 'network', 'sign-in'],
      description: 'Go back to what Flui does when nothing is set',
    }),
    yes: yesFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceDefaults);
    const json = flags.output === 'json';
    const changes = (
      ['for', 'network', 'allow', 'sign-in', 'reset'] as const
    ).some((name) => flags[name] !== undefined);
    if (json && changes && !flags.yes) {
      throw new Error('-o json asks nothing: add --yes.');
    }
    if (!json) printContextBanner();
    const { stacks, project } = await openProject(flags.project);
    const stack = findSavedStack(await stacks.list(project.id), args.stack);
    if (stack.instanceDefaults === undefined) {
      throw new Error(
        'This version of Flui has no defaults for the temporary instances of a stack. Update it to use them.',
      );
    }
    let defaults = stack.instanceDefaults;
    if (changes) {
      const next = nextDefaults(defaults, flags);
      if (
        next.signIn === false &&
        defaults?.signIn !== false &&
        !flags.yes &&
        !(await confirmPrompt(
          `   Let anybody open the next temporary instances of ${stack.name} without signing in, those of pull requests included?`,
          false,
        ))
      ) {
        this.log('\n   Nothing was changed.\n');
        return;
      }
      const saved = await stacks.setInstanceDefaults(
        project.id,
        stack.id,
        next,
      );
      defaults = saved.instanceDefaults;
    }
    if (json) {
      this.log(JSON.stringify(defaults, null, 2));
      return;
    }
    this.log('');
    for (const line of defaultsLines(stack.name, defaults)) this.log(line);
    this.log('');
  }
}
