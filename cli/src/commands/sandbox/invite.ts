import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { SandboxClient } from '../../lib/sandbox-client';
import { printContextBanner } from '../../lib/context-banner';
import { trialLines } from './trials';

/**
 * Invites a person to the demo with a trial waiting for their address. They
 * sign in with it by any provider; the days start at their first deploy.
 */
export default class SandboxInvite extends Command {
  static readonly description =
    'Invite a person to a trial of the demo; the days start at their first deploy';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> ada@example.com',
    '<%= config.bin %> <%= command.id %> ada@example.com --early --note "meetup"',
    '<%= config.bin %> <%= command.id %> ada@example.com --days 45',
  ];
  static readonly args = {
    email: Args.string({
      description: 'The address the person will sign in with',
      required: true,
    }),
  };
  static readonly flags = {
    early: Flags.boolean({
      default: false,
      description:
        'One of the first users: the early length (90 days by default)',
    }),
    days: Flags.integer({
      min: 1,
      description:
        'A length of its own, in days, instead of the standard or early one',
    }),
    note: Flags.string({ description: 'Why, for the record' }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(SandboxInvite);
    printContextBanner();
    const result = await SandboxClient.fromConfig().inviteTrial({
      email: args.email,
      early: flags.early || undefined,
      days: flags.days,
      note: flags.note,
    });

    if (flags.json) {
      this.log(JSON.stringify(result, null, 2));
      return;
    }
    this.log('');
    for (const line of trialLines(result.trial)) this.log(line);
    this.log(
      result.mailed
        ? chalk.green(`\n   Invitation mailed to ${args.email}.\n`)
        : chalk.yellow(
            `\n   The invitation stands, but it was not mailed: no mail connection is set up. ` +
              `Tell ${args.email} to sign in to the demo with this address.\n`,
          ),
    );
  }
}
