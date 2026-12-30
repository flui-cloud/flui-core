import { Args, Command } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import { outputFlag } from '../../../lib/stack-copy-input';
import { projectFlag } from '../../../lib/stack-flags';
import { previewLines } from '../../../lib/stack-preview-view';
import { clusterNames, openPreviews } from '../../../lib/stack-previews';

export default class StackPreviewShow extends Command {
  static readonly description =
    'What Flui does by itself for the pull requests of a stack, which components are set up for it, and how far it is with each pull request.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop',
    '<%= config.bin %> <%= command.id %> shop -o json',
  ];
  static readonly args = {
    stack: Args.string({
      description: 'Stack name, short name or id',
      required: true,
    }),
  };
  static readonly flags = { project: projectFlag, output: outputFlag };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackPreviewShow);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const { previews, project, stack } = await openPreviews(
      args.stack,
      flags.project,
    );
    const now = await previews.get(project.id, stack.id);
    if (json) {
      this.log(JSON.stringify(now, null, 2));
      return;
    }
    const named = await clusterNames(now);
    for (const line of previewLines(stack.name, now, named)) this.log(line);
    this.log('');
  }
}
