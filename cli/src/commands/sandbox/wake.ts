import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { SandboxClient } from '../../lib/sandbox-client';

export default class SandboxWake extends Command {
  static readonly description =
    'Start the applications of your trial space again after it went to sleep';
  static readonly examples = ['<%= config.bin %> <%= command.id %>'];
  static readonly flags = {
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(SandboxWake);
    const session = await SandboxClient.fromConfig().wake();
    if (flags.json) {
      this.log(JSON.stringify(session, null, 2));
      return;
    }
    if (session.asleepSince) {
      this.error(
        'Some applications did not start. Run the command again, or look at them with flui app list.',
      );
    }
    this.log(
      chalk.green(
        '\n   Your space is awake. Its applications answer in a moment.\n',
      ),
    );
  }
}
