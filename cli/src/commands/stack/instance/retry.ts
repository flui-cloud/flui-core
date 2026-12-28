import { Command } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import {
  dataCheckedFlag,
  noWaitFlag,
  outputFlag,
  instanceArg,
} from '../../../lib/stack-copy-input';
import { waitingBackupLines } from '../../../lib/stack-copy-view';
import { projectFlag } from '../../../lib/stack-flags';
import {
  findInstance,
  openProject,
  tellHowItEnds,
} from '../../../lib/stack-instances';

export default class StackInstanceRetry extends Command {
  static readonly description =
    'Try again to prepare a temporary instance that stopped, on the data it has now. One whose data needs a check goes on only with --data-checked. It does not copy the data of the original again: when what was copied was removed, use flui stack instance recreate-data with --with-data.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> k3x9q2',
    '<%= config.bin %> <%= command.id %> k3x9q2 --data-checked',
  ];
  static readonly args = { instance: instanceArg };
  static readonly flags = {
    project: projectFlag,
    'data-checked': dataCheckedFlag,
    'no-wait': noWaitFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceRetry);
    const json = flags.output === 'json';
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const { id } = await findInstance(opened, args.instance);
    if (!json) {
      const waiting = waitingBackupLines(
        await opened.copies.get(opened.project.id, id),
      );
      if (waiting.length) this.log('\n   This is loaded into it:');
      for (const line of waiting) this.log(`     ${line}`);
    }
    await opened.copies.retry(opened.project.id, id, flags['data-checked']);
    const ok = await tellHowItEnds(
      opened,
      id,
      { json, wait: !flags['no-wait'] },
      (line) => this.log(line),
    );
    if (!ok) this.exit(1);
  }
}
