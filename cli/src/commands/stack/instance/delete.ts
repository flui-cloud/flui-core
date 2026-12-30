import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printContextBanner } from '../../../lib/context-banner';
import { waitUntilGone } from '../../../lib/held-instances';
import { confirmPrompt } from '../../../lib/prompts';
import type { Instance, InstanceRemoval } from '../../../lib/stack-copy-client';
import {
  noWaitFlag,
  outputFlag,
  yesFlag,
  instanceArg,
} from '../../../lib/stack-copy-input';
import {
  lastBackupLines,
  lastBackupPlanLines,
  remainLines,
  removalLines,
} from '../../../lib/stack-copy-view';
import { projectFlag } from '../../../lib/stack-flags';
import { findInstance, named, openProject } from '../../../lib/stack-instances';

export default class StackInstanceDelete extends Command {
  static readonly description =
    'Remove a temporary instance now, with everything in it, instead of waiting for its end. It shows what goes away and asks first. The stack it came from does not change.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> k3x9q2',
    '<%= config.bin %> <%= command.id %> checkout-42 --yes -o json',
    '<%= config.bin %> <%= command.id %> k3x9q2 --last-backup',
    '<%= config.bin %> <%= command.id %> k3x9q2 --no-last-backup',
  ];
  static readonly args = { instance: instanceArg };
  static readonly flags = {
    project: projectFlag,
    'last-backup': Flags.boolean({
      allowNo: true,
      description:
        'Back up its PostgreSQL and MariaDB databases first, where those of the original ones go, and remove nothing until they are stored. Kept 30 days. Again on one whose backup could not be made, it is tried again; with --no-last-backup it goes without',
    }),
    yes: yesFlag,
    'no-wait': noWaitFlag,
    output: outputFlag,
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(StackInstanceDelete);
    const json = flags.output === 'json';
    if (json && !flags.yes) {
      throw new Error('-o json asks nothing: add --yes.');
    }
    if (!json) printContextBanner();
    const opened = await openProject(flags.project);
    const { copies, project } = opened;
    const found = await findInstance(opened, args.instance);
    const { id, name } = found;
    const lastBackup = flags['last-backup'];
    const ref = named(opened, found);
    const preview =
      !json || lastBackup
        ? await copies.removalPreview(project.id, id)
        : undefined;
    if (!json) this.show(name, preview, lastBackup);
    if (lastBackup) this.assertPossible(preview, json);
    if (!flags.yes && !(await confirmPrompt(`   Remove ${name}?`, false))) {
      this.log('\n   Nothing was removed.\n');
      return;
    }
    const asked = await copies.remove(project.id, id, lastBackup);
    if (asked.lastBackup?.state === 'waking' && !json) {
      this.log(
        `\n   ${name} wakes up first. It is backed up and removed by itself after that. Follow it with: flui stack instance show ${ref}\n`,
      );
      return;
    }
    if (flags['no-wait'] || asked.lastBackup?.state === 'waking') {
      this.log(
        json
          ? JSON.stringify(asked, null, 2)
          : `\n   ${name} is being removed. Follow it with: flui stack instance show ${ref}\n`,
      );
      return;
    }
    const [left] = await waitUntilGone(copies, project.id, [asked], json);
    const now = await copies.get(project.id, id);
    if (json) this.log(JSON.stringify(now, null, 2));
    else if (left) this.tellLeft(now, name, ref);
    else this.log(`\n   ${chalk.bold(name)} is gone.\n`);
    if (left) this.exit(1);
  }

  private show(
    name: string,
    preview: InstanceRemoval,
    lastBackup: boolean | undefined,
  ): void {
    for (const line of removalLines(name, preview)) this.log(line);
    for (const line of lastBackupPlanLines(preview, lastBackup)) {
      this.log(line);
    }
    this.log('');
  }

  private assertPossible({ lastBackup }: InstanceRemoval, json: boolean): void {
    // An older Flui says nothing of it, and would remove it without one.
    if (lastBackup?.possible === true) return;
    const why =
      lastBackup?.reason ?? 'This Flui makes no last backups: update it first.';
    if (json) throw new Error(`Nothing was removed. ${why}`);
    if (!lastBackup) this.log(`   ${why}`);
    this.log('   Nothing was removed.\n');
    this.exit(1);
  }

  /** Why it is still there, and what can be done about it. */
  private tellLeft(now: Instance, name: string, ref: string): void {
    const waits = now.lastBackup?.state === 'blocked';
    const blocked = now.state === 'removal_blocked' && !waits;
    const goesOn = waits
      ? `\n   Nothing of ${name} was removed.`
      : `\n   ${name} is not gone yet. Its removal goes on by itself.`;
    this.log(
      chalk.yellow(
        blocked
          ? `\n   ${name} could not be removed completely. Flui keeps trying.`
          : goesOn,
      ),
    );
    if (now.lastBackup) {
      for (const line of lastBackupLines(now)) this.log(line);
    } else {
      if (now.lastError) this.log(`   ${now.lastError}`);
      for (const line of remainLines(now)) this.log(line);
    }
    if (waits) {
      this.log(
        `\n   To try again: flui stack instance delete ${ref} --last-backup\n   To go without: flui stack instance delete ${ref} --no-last-backup`,
      );
    }
    if (blocked) {
      this.log(
        `\n   An administrator can stop waiting for it: flui stack instance abandon ${ref}`,
      );
    }
    this.log('');
  }
}
