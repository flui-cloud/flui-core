import { Command } from '@oclif/core';
import { printContextBanner } from '../../../../lib/context-banner';
import { confirmPrompt } from '../../../../lib/prompts';
import { resolveClusterRef } from '../../../../lib/resolve-cluster';
import { outputFlag, yesFlag } from '../../../../lib/stack-copy-input';
import { projectFlag } from '../../../../lib/stack-flags';
import {
  forkClusterFlag,
  stackArg,
  viaFlag,
} from '../../../../lib/stack-fork-input';
import {
  forkPlanLines,
  savedForkLines,
} from '../../../../lib/stack-preview-view';
import { clusterNames, openPreviews } from '../../../../lib/stack-previews';

export default class StackPreviewForksAllow extends Command {
  static readonly description =
    'Let pull requests from forks of a stack run, on one cluster kept apart. Whoever can open a pull request then runs code there, in your name. It shows what Flui does not protect you from and asks before saving. Only for an administrator of the installation.\n\n' +
    'Their instances get no value of the stack, start with empty or sample data, last a day at most, and cannot be released. Run it again after setting up previews for another component, or to change the cluster.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> shop --cluster strangers',
    '<%= config.bin %> <%= command.id %> shop --cluster strangers --via pull-request',
  ];
  static readonly args = { stack: stackArg };
  static readonly flags = {
    project: projectFlag,
    cluster: forkClusterFlag,
    via: viaFlag,
    yes: yesFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackPreviewForksAllow);
    const json = flags.output === 'json';
    if (json && !flags.yes) {
      throw new Error('-o json asks nothing: add --yes, or use plan.');
    }
    if (!json) printContextBanner();
    const { previews, project, stack } = await openPreviews(
      args.stack,
      flags.project,
    );
    const input = {
      clusterId: (await resolveClusterRef(flags.cluster)).id,
      delivery: flags.via,
    };
    if (!json) {
      const plan = await previews.planForks(project.id, stack.id, input);
      for (const line of forkPlanLines(stack.name, plan, { files: false })) {
        this.log(line);
      }
      this.log('');
      if (plan.blocked.length) this.exit(1);
      if (
        !flags.yes &&
        !(await confirmPrompt(
          `   Run code from forks of ${stack.name} on ${plan.clusterName ?? plan.clusterId}?`,
          false,
        ))
      ) {
        this.log('\n   Nothing was changed.\n');
        return;
      }
    }
    const saved = await previews.allowForks(project.id, stack.id, input);
    if (json) {
      this.log(JSON.stringify(saved, null, 2));
      return;
    }
    const named = await clusterNames(saved);
    for (const line of savedForkLines(stack.name, saved, named)) this.log(line);
    this.log('');
  }
}
