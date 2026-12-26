import { Args, Command, Flags } from '@oclif/core';
import { SandboxClient } from '../../../lib/sandbox-client';
import { printContextBanner } from '../../../lib/context-banner';
import { trialLines } from '../trials';

export default class SandboxTrialResume extends Command {
  static readonly description =
    'Resume a suspended trial: the applications the suspension stopped start again';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> ada@example.com',
  ];
  static readonly args = {
    ref: Args.string({
      description: 'Email address, trial id or user id',
      required: true,
    }),
  };
  static readonly flags = {
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(SandboxTrialResume);
    printContextBanner();
    const trial = await SandboxClient.fromConfig().resumeTrial(args.ref);
    if (flags.json) {
      this.log(JSON.stringify(trial, null, 2));
      return;
    }
    this.log('');
    for (const line of trialLines(trial)) this.log(line);
    this.log('');
  }
}
