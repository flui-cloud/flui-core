import { Command } from '@oclif/core';
import chalk from 'chalk';
import { profiled } from '../../../lib/flui-command';
import { ProfileManager } from '../../../lib/profile-manager';
import { RebuildJournal } from '../../../lib/rebuild/rebuild-record';
import {
  installationOf,
  reportDoneSteps,
} from '../../../lib/rebuild/rebuild-remote';

export default class EnvRebuildClose extends Command {
  static readonly description =
    'Close the rebuild in progress, so a new one can start. The record stays readable with `flui env rebuild status --id <id>`.';

  async run(): Promise<void> {
    const record = new RebuildJournal().close();
    if (!record) {
      this.log('\n   No rebuild in progress.\n');
      return;
    }
    const installation = installationOf(record);
    if (installation) await reportDoneSteps(installation, record);
    const profile =
      record.steps.create?.facts?.profile ?? ProfileManager.getActiveProfile();
    const again = chalk.cyan(
      profiled(`flui env rebuild status --id ${record.id}`, profile),
    );
    this.log(
      `\n   ${chalk.green('✔')} Rebuild ${record.id} closed. Read it again with ${again}\n`,
    );
  }
}
