import { Command } from '@oclif/core';
import { printContextBanner } from '../../../../lib/context-banner';
import { resolveClusterRef } from '../../../../lib/resolve-cluster';
import { outputFlag } from '../../../../lib/stack-copy-input';
import { projectFlag } from '../../../../lib/stack-flags';
import {
  forkClusterFlag,
  stackArg,
  viaFlag,
} from '../../../../lib/stack-fork-input';
import { forkPlanLines } from '../../../../lib/stack-preview-view';
import { openPreviews } from '../../../../lib/stack-previews';

export default class StackPreviewForksPlan extends Command {
  static readonly description =
    'Show what allowing pull requests from forks would mean, and save nothing: what Flui sees to, what it does not protect you from, what it found on that cluster, and the whole file added to each repository. Only for an administrator of the installation.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop --cluster strangers',
  ];
  static readonly args = { stack: stackArg };
  static readonly flags = {
    project: projectFlag,
    cluster: forkClusterFlag,
    via: viaFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackPreviewForksPlan);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const { previews, project, stack } = await openPreviews(
      args.stack,
      flags.project,
    );
    const plan = await previews.planForks(project.id, stack.id, {
      clusterId: (await resolveClusterRef(flags.cluster)).id,
      delivery: flags.via,
    });
    if (json) this.log(JSON.stringify(plan, null, 2));
    else {
      for (const line of forkPlanLines(stack.name, plan, { files: true })) {
        this.log(line);
      }
      this.log('');
    }
    if (plan.blocked.length) this.exit(1);
  }
}
