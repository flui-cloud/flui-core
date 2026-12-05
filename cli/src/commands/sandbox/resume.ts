import { Command, Flags } from '@oclif/core';
import { printContextBanner } from '../../lib/context-banner';
import { SandboxClient } from '../../lib/sandbox-client';
import { sandboxSettingsLines } from '../../lib/sandbox-settings-view';

export default class SandboxResume extends Command {
  static readonly description =
    'Let guests deploy again: their first deploy takes an area, while there is one';
  static readonly examples = ['<%= config.bin %> <%= command.id %>'];
  static readonly flags = { json: Flags.boolean({ default: false }) };

  async run(): Promise<void> {
    const { flags } = await this.parse(SandboxResume);
    if (!flags.json) printContextBanner();
    const settings = await SandboxClient.fromConfig().updateSettings({
      acceptingClaims: true,
    });
    if (flags.json) {
      this.log(JSON.stringify(settings, null, 2));
      return;
    }
    this.log('');
    for (const line of sandboxSettingsLines(settings)) this.log(line);
    if (settings.maxSlots === 0) {
      this.log(
        '\n   Open, but with no areas: set some with `flui sandbox slots <n>`.',
      );
    }
    this.log('');
  }
}
