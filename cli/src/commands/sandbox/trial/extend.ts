import { Args, Command, Flags } from '@oclif/core';
import { SandboxClient } from '../../../lib/sandbox-client';
import { printContextBanner } from '../../../lib/context-banner';
import { trialLines } from '../trials';

export default class SandboxTrialExtend extends Command {
  static readonly description =
    'Give a trial more time. An ended trial still in its grace period becomes active again and its applications start.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> ada@example.com --days 30',
    '<%= config.bin %> <%= command.id %> ada@example.com --until 2027-03-31 --note "pilot"',
  ];
  static readonly args = {
    ref: Args.string({
      description: 'Email address, trial id or user id',
      required: true,
    }),
  };
  static readonly flags = {
    days: Flags.integer({
      min: 1,
      description:
        'Days to add, counted from the later of the current end and today',
      exclusive: ['until'],
    }),
    until: Flags.string({
      description: 'The new end, as YYYY-MM-DD (through the end of that day)',
      exclusive: ['days'],
    }),
    note: Flags.string({ description: 'Why, for the record' }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(SandboxTrialExtend);
    if (!flags.days && !flags.until) {
      this.error('Give --days or --until.', { exit: 2 });
    }
    if (flags.until && Number.isNaN(Date.parse(flags.until))) {
      this.error(`"${flags.until}" is not a date. Use YYYY-MM-DD.`, {
        exit: 2,
      });
    }
    printContextBanner();
    const trial = await SandboxClient.fromConfig().extendTrial(args.ref, {
      days: flags.days,
      until: flags.until,
      note: flags.note,
    });
    if (flags.json) {
      this.log(JSON.stringify(trial, null, 2));
      return;
    }
    this.log('');
    for (const line of trialLines(trial)) this.log(line);
    this.log('');
  }
}
