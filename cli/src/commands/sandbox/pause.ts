import { Command, Flags } from '@oclif/core';
import { printContextBanner } from '../../lib/context-banner';
import { SandboxClient } from '../../lib/sandbox-client';
import { sandboxSettingsLines } from '../../lib/sandbox-settings-view';

/**
 * Closes the door to new guest areas at once, on every replica, without a
 * restart. Nobody is turned out: guests keep what they hold until it ends.
 */
export default class SandboxPause extends Command {
  static readonly description =
    'Stop new guests from deploying; those already in keep their areas';
  static readonly examples = ['<%= config.bin %> <%= command.id %>'];
  static readonly flags = { json: Flags.boolean({ default: false }) };

  async run(): Promise<void> {
    const { flags } = await this.parse(SandboxPause);
    if (!flags.json) printContextBanner();
    const settings = await SandboxClient.fromConfig().updateSettings({
      acceptingClaims: false,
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
