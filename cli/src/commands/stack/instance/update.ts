import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../../lib/context-banner';
import { confirmPrompt } from '../../../lib/prompts';
import type { CopyVersion, Instance } from '../../../lib/stack-copy-client';
import {
  COMPONENT_HELP,
  dataCheckedFlag,
  noWaitFlag,
  outputFlag,
  versionOf,
  yesFlag,
  instanceArg,
} from '../../../lib/stack-copy-input';
import {
  aboutMinutes,
  waitingBackupLines,
  versionWords,
} from '../../../lib/stack-copy-view';
import { projectFlag } from '../../../lib/stack-flags';
import {
  Opened,
  findInstance,
  openProject,
  tellHowItEnds,
} from '../../../lib/stack-instances';

export default class StackInstanceUpdate extends Command {
  static readonly description =
    'Bring components of a temporary instance to another version. Those not named keep theirs, the data stays, and the stack it came from does not change.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> k3x9q2 --component api=commit:4f1c2e9',
    '<%= config.bin %> <%= command.id %> k3x9q2 --component api=pr:42 --save-data',
    '<%= config.bin %> <%= command.id %> checkout-42 --component api=branch:feature/checkout --yes -o json',
  ];
  static readonly args = { instance: instanceArg };
  static readonly flags = {
    project: projectFlag,
    component: Flags.string({
      multiple: true,
      required: true,
      description: COMPONENT_HELP.replace(/\. A component left out.*/, ''),
    }),
    'data-checked': dataCheckedFlag,
    'save-data': Flags.boolean({
      default: false,
      description:
        'Save everything on its volumes first, databases and files, so that flui stack instance restore-data can put it back. It is stopped meanwhile',
    }),
    yes: yesFlag,
    'no-wait': noWaitFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceUpdate);
    const json = flags.output === 'json';
    if (json && !flags.yes) {
      throw new Error('-o json asks nothing: add --yes.');
    }
    const versions = flags.component.map(versionOf);
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const instance = await findInstance(opened, args.instance);
    if (!json) {
      await this.show(opened, instance, versions, flags['save-data']);
    }
    if (
      !flags.yes &&
      !(await confirmPrompt(`   Update ${instance.name}?`, false))
    ) {
      this.log('\n   Nothing changed.\n');
      return;
    }
    await opened.copies.change(opened.project.id, instance.id, {
      versions,
      ...(flags['data-checked'] ? { dataChecked: true } : {}),
      ...(flags['save-data'] ? { saveData: true } : {}),
    });
    const ok = await tellHowItEnds(
      opened,
      instance.id,
      { json, wait: !flags['no-wait'] },
      (line) => this.log(line),
    );
    if (!ok) this.exit(1);
  }

  private async show(
    opened: Opened,
    instance: Instance,
    versions: CopyVersion[],
    savesData: boolean,
  ): Promise<void> {
    this.log(`\n   ${chalk.bold(instance.name)}`);
    for (const v of versions) {
      const was = instance.versions.find((i) => i.component === v.component);
      this.log(
        `     ${chalk.bold(v.component)}  ${was ? `${versionWords(was)} -> ` : ''}${versionWords(v)}`,
      );
    }
    const now = await opened.copies.get(opened.project.id, instance.id);
    const waiting = waitingBackupLines(now);
    this.log(
      waiting.length
        ? '   The other components stay as they are, and this is loaded into it:'
        : '   The other components and the data stay as they are.',
    );
    for (const line of waiting) this.log(`     ${line}`);
    if (savesData) {
      const { data } = now;
      this.log(
        data?.saveMinutes
          ? `   All of it stops while its data is saved, for ${aboutMinutes(data.saveMinutes)} as last measured.`
          : '   All of it stops while its data is saved. For how long is measured before anything stops, and it is refused above an hour.',
      );
      for (const line of data?.notKept ?? []) this.log(`   ${line}`);
    }
    this.log('');
  }
}
