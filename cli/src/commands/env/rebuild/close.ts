import { Command } from '@oclif/core';
import chalk from 'chalk';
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
    const again = chalk.cyan(`flui env rebuild status --id ${record.id}`);
    this.log(
      `\n   ${chalk.green('✔')} Rebuild ${record.id} closed. Read it again with ${again}\n`,
    );
  }
}
