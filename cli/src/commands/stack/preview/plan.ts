import { Args, Command } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import { outputFlag } from '../../../lib/stack-copy-input';
import { projectFlag } from '../../../lib/stack-flags';
import { nextPreviews, previewFlags } from '../../../lib/stack-preview-input';
import { previewPlanLines } from '../../../lib/stack-preview-view';
import { clusterNames, openPreviews } from '../../../lib/stack-previews';

export default class StackPreviewPlan extends Command {
  static readonly description =
    'Show what changing the settings for the pull requests of a stack would do, and save nothing: the whole file and the secrets that go into each repository, the values whoever opens a pull request will be able to read, and what stands in the way. It takes the same flags as set.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop --set-up api --create --update --remove',
    '<%= config.bin %> <%= command.id %> shop --take-away api -o json',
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
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackPreviewPlan);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const { previews, project, stack } = await openPreviews(
      args.stack,
      flags.project,
    );
    const now = await previews.get(project.id, stack.id);
    const plan = await previews.plan(
      project.id,
      stack.id,
      await nextPreviews(now, flags),
    );
    if (json) this.log(JSON.stringify(plan, null, 2));
    else {
      const named = await clusterNames(plan);
      for (const line of previewPlanLines(
        stack.name,
        plan,
        { files: true },
        named,
      )) {
        this.log(line);
      }
      this.log('');
    }
    if (plan.blocked.length) this.exit(1);
  }
}
