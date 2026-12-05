import { Command, Flags } from '@oclif/core';
import { printContextBanner } from '../../lib/context-banner';
import { SandboxClient } from '../../lib/sandbox-client';
import { sandboxSettingsLines } from '../../lib/sandbox-settings-view';

export default class SandboxSettings extends Command {
  static readonly description =
    'Show whether guests may deploy, how many areas they may hold, and on which cluster';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --reset',
  ];
  static readonly flags = {
    reset: Flags.boolean({
      default: false,
      description:
        'Hand the pause and the number of areas back to the environment (the cluster has its own: flui sandbox cluster --environment)',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(SandboxSettings);
    if (!flags.json) printContextBanner();
    const sandbox = SandboxClient.fromConfig();
    const settings = flags.reset
      ? await sandbox.updateSettings({ acceptingClaims: null, maxSlots: null })
      : await sandbox.settings();
    if (flags.json) {
      this.log(JSON.stringify(settings, null, 2));
      return;
    }
    this.log('');
    for (const line of sandboxSettingsLines(settings)) this.log(line);
    this.log('');
  }
}
