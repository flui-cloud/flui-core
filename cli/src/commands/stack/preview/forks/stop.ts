import { Command } from '@oclif/core';
import { printContextBanner } from '../../../../lib/context-banner';
import { outputFlag } from '../../../../lib/stack-copy-input';
import { projectFlag } from '../../../../lib/stack-flags';
import { stackArg, viaFlag } from '../../../../lib/stack-fork-input';
import { savedForkLines } from '../../../../lib/stack-preview-view';
import { clusterNames, openPreviews } from '../../../../lib/stack-previews';

export default class StackPreviewForksStop extends Command {
  static readonly description =
    'Stop building and running pull requests from forks of a stack, at once, and take their workflow out of the repositories. The instances there are stay until their time is up, or until their pull request is closed if the previews of the stack remove them then: to remove one now, use flui stack instance delete.';
  static readonly examples = ['<%= config.bin %> <%= command.id %> shop'];
  static readonly args = { stack: stackArg };
  static readonly flags = {
    project: projectFlag,
    via: viaFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackPreviewForksStop);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const { previews, project, stack } = await openPreviews(
      args.stack,
      flags.project,
    );
    const saved = await previews.stopForks(project.id, stack.id, flags.via);
    if (json) {
      this.log(JSON.stringify(saved, null, 2));
      return;
    }
    const named = await clusterNames(saved);
    for (const line of savedForkLines(stack.name, saved, named)) this.log(line);
    this.log('');
  }
}
