import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { SandboxClient } from '../../../lib/sandbox-client';
import { confirmByTypingPrompt } from '../../../lib/prompts';
import { printContextBanner } from '../../../lib/context-banner';
import { trialLines } from '../trials';

export default class SandboxTrialEnd extends Command {
  static readonly description =
    'End a trial now: its applications stop, its keys are revoked, and its space is deleted after the grace period, if there is one';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> ada@example.com',
    '<%= config.bin %> <%= command.id %> ada@example.com --yes --note "abuse"',
  ];
  static readonly args = {
    ref: Args.string({
      description: 'Email address, trial id or user id',
      required: true,
    }),
  };
  static readonly flags = {
    yes: Flags.boolean({
      char: 'y',
      default: false,
      description: 'Skip the confirmation',
    }),
    note: Flags.string({ description: 'Why, for the record' }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(SandboxTrialEnd);
    printContextBanner();

    if (!flags.yes) {
      this.log(
        chalk.yellow(
          `\n   The trial of ${chalk.bold(args.ref)} ends now: its applications stop, ` +
            `its keys are revoked, and its space is deleted after the grace period, if there is one.`,
        ),
      );
      const ok = await confirmByTypingPrompt(
        '   Type it again to confirm',
        args.ref,
      );
      if (!ok) {
        this.log(chalk.dim('\n   Left alone.\n'));
        return;
      }
    }

    const trial = await SandboxClient.fromConfig().endTrial(
      args.ref,
      flags.note,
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
