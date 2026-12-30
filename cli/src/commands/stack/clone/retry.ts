import { Command } from '@oclif/core';
import { printContextBanner } from '../../../lib/context-banner';
import { copyArg, tellHowCloneEnds } from '../../../lib/stack-clones';
import { realDataPlanLines } from '../../../lib/stack-copy-view';
import {
  dataCheckedFlag,
  noWaitFlag,
  outputFlag,
  yesFlag,
} from '../../../lib/stack-copy-input';
import {
  assertConfirmed,
  choicesIn,
  confirmRealData,
  confirmedBy,
  dataKeysIn,
  databasesIn,
  retryDataFlags,
} from '../../../lib/stack-real-data';
import { projectFlag } from '../../../lib/stack-flags';
import { openProject } from '../../../lib/stack-instances';
import { findSavedStack } from '../../../lib/stack-refs';

export default class StackCloneRetry extends Command {
  static readonly description =
    'Go on making a permanent copy of a stack that stopped, on the data it has now. One whose data needs a check goes on only with --data-checked. One that was to have the data of the original, and stopped before that was ready, goes on only with --with-data: it is copied again, and you confirm it as the first time. For a temporary instance, use flui stack instance recreate-data with --with-data.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> "Shop staging"',
    '<%= config.bin %> <%= command.id %> "Shop staging" --data-checked',
    '<%= config.bin %> <%= command.id %> "Shop staging" --with-data',
  ];
  static readonly args = { stack: copyArg };
  static readonly flags = {
    project: projectFlag,
    'data-checked': { ...dataCheckedFlag, exclusive: ['with-data'] },
    ...retryDataFlags,
    yes: yesFlag,
    'no-wait': noWaitFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackCloneRetry);
    const json = flags.output === 'json';
    const withData = flags['with-data'];
    if (withData && json && !flags.yes) {
      throw new Error('-o json asks nothing: add --yes.');
    }
    assertConfirmed(flags);
    const data = { dataKeys: dataKeysIn(flags), databases: databasesIn(flags) };
    if (!json) printContextBanner();
    const { stacks, copies, project } = await openProject(flags.project);
    const { id } = findSavedStack(await stacks.list(project.id), args.stack);
    if (withData) {
      let said = confirmedBy(flags);
      const planned = () =>
        copies.planCloneDataAgain(project.id, id, { ...data });
      if (!json) {
        const plan = await planned();
        for (const line of realDataPlanLines(plan)) this.log(line);
        this.log('');
        if (plan.refused.length) this.exit(1);
        said = await confirmRealData(plan, flags);
        if (!said) {
          this.log('\n   Nothing changed.\n');
          return;
        }
      } else {
        data.databases = choicesIn(await planned(), data.databases);
      }
      await copies.copyCloneDataAgain(project.id, id, {
        ...data,
        ...said,
      });
    } else {
      await copies.retryClone(project.id, id, flags['data-checked']);
    }
    const ok = await tellHowCloneEnds(
      copies,
      project,
      id,
      { json, wait: !flags['no-wait'] },
      (line) => this.log(line),
    );
    if (!ok) this.exit(1);
  }
}
