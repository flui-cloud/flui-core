import { Command, Flags } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import { copyArg, tellHowCloneEnds } from '../../../lib/stack-clones';
import { outputFlag } from '../../../lib/stack-copy-input';
import { projectFlag } from '../../../lib/stack-flags';
import { openProject } from '../../../lib/stack-instances';
import { findSavedStack } from '../../../lib/stack-refs';

export default class StackCloneStatus extends Command {
  static readonly description =
    'How far a permanent copy of a stack is. With --wait, follow it until it is done or stops.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> "Shop staging"',
    '<%= config.bin %> <%= command.id %> "Shop staging" --wait -o json',
  ];
  static readonly args = { stack: copyArg };
  static readonly flags = {
    project: projectFlag,
    wait: Flags.boolean({
      default: false,
      description: 'Follow it until it is done or stops',
    }),
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackCloneStatus);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const { stacks, copies, project } = await openProject(flags.project);
    const { id } = findSavedStack(await stacks.list(project.id), args.stack);
    const ok = await tellHowCloneEnds(
      copies,
      project,
      id,
      { json, wait: flags.wait },
      (line) => this.log(line),
    );
    if (!ok) this.exit(1);
  }
}
