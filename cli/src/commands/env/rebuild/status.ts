import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { fluiCommand, profiled } from '../../../lib/flui-command';
import { ProfileManager } from '../../../lib/profile-manager';
import { RebuildJournal } from '../../../lib/rebuild/rebuild-record';
import {
  nextStep,
  rebuildWarnings,
  stepViews,
} from '../../../lib/rebuild/rebuild-steps';

export default class EnvRebuildStatus extends Command {
  static readonly description =
    'Where the rebuild of a lost installation stands: each step, who takes it, and the exact command for the next one.';

  static readonly flags = {
    id: Flags.string({
      description: 'A rebuild record other than the one in progress',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(EnvRebuildStatus);
    const journal = new RebuildJournal();
    const record = flags.id ? journal.read(flags.id) : journal.active();
    if (!record) {
      if (flags.json) {
        this.log(JSON.stringify({ rebuild: null }, null, 2));
        return;
      }
      this.log(
        '\n   No rebuild in progress. One starts with the first step, finding the platform backup:\n' +
          `   ${chalk.cyan(fluiCommand('backup platform download --bucket <bucket> --endpoint <endpoint>'))}\n`,
      );
      return;
    }

    const views = stepViews(record);
    const next = nextStep(record);
    const warnings = rebuildWarnings(record);
    if (flags.json) {
      this.log(
        JSON.stringify(
          {
            rebuild: {
              id: record.id,
              startedAt: record.startedAt,
              closedAt: record.closedAt ?? null,
              steps: views.map((v) => ({
                id: v.step.id,
                title: v.step.title,
                who: v.step.who,
                irreversible: v.step.irreversible,
                done: v.done,
                at: v.at ?? null,
                facts: v.facts ?? {},
              })),
              next: next
                ? { id: next.id, who: next.who, command: next.command(record) }
                : null,
              warnings,
            },
          },
          null,
          2,
        ),
      );
      return;
    }

    const started = chalk.dim(`started ${record.startedAt}`);
    this.log(`\n   ${chalk.bold('Rebuild')} ${record.id} ${started}`);
    views.forEach((v, i) => {
      const mark = v.done ? chalk.green('✓') : chalk.dim('·');
      const who = v.step.who === 'you' ? chalk.yellow('you') : 'Flui';
      const undo = v.step.irreversible ? ', cannot be undone' : '';
      const detail = chalk.dim(`(${who}${undo})`);
      this.log(
        `   ${mark} ${String(i + 1).padStart(2)}. ${v.step.title} ${detail}`,
      );
    });
    for (const w of warnings) this.log(chalk.red(`\n   ⚠  ${w}`));
    if (next) {
      const profile =
        record.steps.create?.facts?.profile ??
        ProfileManager.getActiveProfile();
      this.log(`\n   ${chalk.bold('Next')}: ${next.title}`);
      this.log(`   ${chalk.cyan(profiled(next.command(record), profile))}\n`);
    } else {
      this.log(`\n   ${chalk.green('✔')} Closed ${record.closedAt}\n`);
    }
  }
}
