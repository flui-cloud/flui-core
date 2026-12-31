import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../lib/context-banner';
import {
  HeldInstance,
  confirmInstancesToo,
  heldBy,
  removeInstancesHelp,
} from '../../lib/held-instances';
import { confirmPrompt } from '../../lib/prompts';
import { StackClient } from '../../lib/stack-client';
import { projectFlag } from '../../lib/stack-flags';
import { findSavedStack } from '../../lib/stack-refs';
import {
  KEEPS_RUNNING,
  dissolveQuestion,
  previewFilesGo,
} from '../../lib/stack-view';

export default class StackDissolve extends Command {
  static readonly description =
    'Remove the group and nothing else. No application is deleted: they all keep running, with their data. To delete one, use flui app delete. Temporary instances of the stack have to go first: they are listed, and removed only if you say so.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop',
    '<%= config.bin %> <%= command.id %> shop --project web-team --yes',
  ];
  static readonly args = {
    stack: Args.string({
      description: 'Stack name, short name or id',
      required: true,
    }),
  };
  static readonly flags = {
    project: projectFlag,
    yes: Flags.boolean({
      char: 'y',
      description: 'Do not ask for confirmation',
      default: false,
    }),
    'remove-instances': Flags.boolean({
      default: false,
      description: removeInstancesHelp,
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackDissolve);
    if (!flags.json) printContextBanner();
    const client = StackClient.fromConfig();
    const project = await client.project(flags.project);
    const stack = findSavedStack(await client.list(project.id), args.stack);
    const files = flags.json
      ? null
      : previewFilesGo(await client.get(project.id, stack.id));
    if (files) this.log(`\n   ${files}`);
    if (!flags.yes && !(await confirmPrompt(dissolveQuestion(stack), false))) {
      this.log('\n   Nothing changed.\n');
      return;
    }
    let removed: HeldInstance[] = [];
    try {
      await client.dissolve(project.id, stack.id);
    } catch (error) {
      removed = heldBy(error);
      if (!removed.length) throw error;
      const agreed = await confirmInstancesToo(
        removed,
        {
          name: stack.name,
          refusal: (error as Error).message,
          agreed: flags['remove-instances'],
          quiet: flags.json,
        },
        (line) => this.log(line),
      );
      if (!agreed) {
        this.log('\n   Nothing changed.\n');
        return;
      }
      await client.dissolve(
        project.id,
        stack.id,
        removed.map((i) => i.id),
      );
    }
    if (flags.json) {
      this.log(
        JSON.stringify(
          {
            dissolved: true,
            stackId: stack.id,
            ...(removed.length ? { removingInstances: removed } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }
    this.log(`\n   Dissolved ${chalk.bold(stack.name)}. ${KEEPS_RUNNING}`);
    for (const { id, name } of removed) {
      this.log(
        `   ${name} is being removed. Follow it with: flui stack instance show ${id} --project ${project.slug}`,
      );
    }
    this.log('');
  }
}
