import { Args, Command, Flags } from '@oclif/core';
import { SandboxClient } from '../../../lib/sandbox-client';
import { printContextBanner } from '../../../lib/context-banner';
import { trialLines } from '../trials';

export default class SandboxTrialSuspend extends Command {
  static readonly description =
    'Suspend a trial: its applications stop and the person can change nothing until you resume it. The days keep running.';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> ada@example.com --reason "unusual traffic"',
  ];
  static readonly args = {
    ref: Args.string({
      description: 'Email address, trial id or user id',
      required: true,
    }),
  };
  static readonly flags = {
    reason: Flags.string({
      description: 'Why. The person reads it',
      required: true,
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(SandboxTrialSuspend);
    printContextBanner();
    const trial = await SandboxClient.fromConfig().suspendTrial(
      args.ref,
      flags.reason,
    );
    if (flags.json) {
      this.log(JSON.stringify(trial, null, 2));
      return;
    }
    this.log('');
    for (const line of trialLines(trial)) this.log(line);
    this.log('');
  }
}
