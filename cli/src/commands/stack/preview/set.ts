import { Args, Command } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import { confirmPrompt } from '../../../lib/prompts';
import { outputFlag, yesFlag } from '../../../lib/stack-copy-input';
import { projectFlag } from '../../../lib/stack-flags';
import type { PreviewsInput } from '../../../lib/stack-preview-client';
import { nextPreviews, previewFlags } from '../../../lib/stack-preview-input';
import {
  previewPlanLines,
  savedPreviewLines,
} from '../../../lib/stack-preview-view';
import { clusterNames, openPreviews } from '../../../lib/stack-previews';

export default class StackPreviewSet extends Command {
  static readonly description =
    'Set what Flui does by itself for the pull requests of a stack. What is not said stays as it is. It shows the files and secrets that go into each repository and the values whoever opens a pull request will be able to read, and asks before saving.\n\n' +
    'What is on is done in your name. The instances there are stay until they end, except that with --remove those of pull requests closed already, and once last backups are turned off those past their end whose last backup has not begun, can go as soon as it is saved: it says which before asking.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop --set-up api --create --update --remove --for 24h',
    '<%= config.bin %> <%= command.id %> shop --set-up api --via pull-request',
    '<%= config.bin %> <%= command.id %> shop --comment --no-recreate --yes -o json',
    '<%= config.bin %> <%= command.id %> shop --off --take-away api',
  ];
  static readonly args = {
    stack: Args.string({
      description: 'Stack name, short name or id',
      required: true,
    }),
  };
  static readonly flags = {
    project: projectFlag,
    ...previewFlags,
    yes: yesFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackPreviewSet);
    const json = flags.output === 'json';
    if (json && !flags.yes) {
      throw new Error('-o json asks nothing: add --yes, or use plan.');
    }
    const said = Object.keys(previewFlags).some(
      (name) => flags[name as keyof typeof previewFlags] !== undefined,
    );
    if (!said) {
      throw new Error(
        'Say what to change, such as --create or --no-comment. To see how it is now: flui stack preview show',
      );
    }
    if (!json) printContextBanner();
    const { previews, project, stack } = await openPreviews(
      args.stack,
      flags.project,
    );
    const input = await nextPreviews(
      await previews.get(project.id, stack.id),
      flags,
    );
    let agreed: Pick<PreviewsInput, 'removes'> = {};
    if (!json) {
      const plan = await previews.plan(project.id, stack.id, input);
      const named = await clusterNames(plan);
      for (const line of previewPlanLines(
        stack.name,
        plan,
        { files: false },
        named,
      )) {
        this.log(line);
      }
      if (plan.adds.length) {
        this.log('\n   To read the whole file first: flui stack preview plan');
      }
      this.log('');
      if (plan.blocked.length) this.exit(1);
      if (
        !flags.yes &&
        !(await confirmPrompt(
          `   Save this for the pull requests of ${stack.name}?`,
          false,
        ))
      ) {
        this.log('\n   Nothing was changed.\n');
        return;
      }
      if (!flags.yes && plan.removesNow) {
        agreed = {
          removes: plan.removesNow.map(({ repository, number }) => ({
            repository,
            number,
          })),
        };
      }
    }
    const saved = await previews.set(project.id, stack.id, {
      ...input,
      ...agreed,
    });
    if (json) {
      this.log(JSON.stringify(saved, null, 2));
      return;
    }
    const named = await clusterNames(saved);
    for (const line of savedPreviewLines(stack.name, saved, named)) {
      this.log(line);
    }
    this.log('');
  }
}
