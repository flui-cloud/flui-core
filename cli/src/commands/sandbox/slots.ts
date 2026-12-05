import { Args, Command, Flags } from '@oclif/core';
import { printContextBanner } from '../../lib/context-banner';
import { SandboxClient } from '../../lib/sandbox-client';
import { sandboxSettingsLines } from '../../lib/sandbox-settings-view';

export default class SandboxSlots extends Command {
  static readonly description =
    'How many guest areas may be held at once; zero sends every newcomer to the waiting list';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> 10',
    '<%= config.bin %> <%= command.id %> --environment',
  ];
  static readonly args = {
    count: Args.integer({ description: 'Number of areas', min: 0 }),
  };
  static readonly flags = {
    environment: Flags.boolean({
      default: false,
      description: 'Use the environment’s number again',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(SandboxSlots);
    if (args.count === undefined && !flags.environment) {
      this.error('Give a number of areas, or --environment.', { exit: 2 });
    }
    if (!flags.json) printContextBanner();
    const settings = await SandboxClient.fromConfig().updateSettings({
      maxSlots: flags.environment ? null : (args.count ?? null),
    });
    if (flags.json) {
      this.log(JSON.stringify(settings, null, 2));
      return;
    }
    this.log('');
    for (const line of sandboxSettingsLines(settings)) this.log(line);
    this.log('');
  }
}
