import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { modulesInUse } from 'src/modules/providers/module-host/provider-modules';
import {
  cliModuleLibrary,
  cliSettings,
} from '../../../lib/cli-provider-modules';

export default class ProviderModuleList extends Command {
  static readonly description =
    'List the provider modules on this computer, and which ones Flui uses.';

  static readonly examples = ['<%= config.bin %> <%= command.id %>'];

  static readonly flags = {
    json: Flags.boolean({ description: 'Print the list as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(ProviderModuleList);
    const config = cliSettings();
    const enabled = modulesInUse(config);
    const modules = await cliModuleLibrary(config).list();
    const newest = new Set<string>();
    const rows = modules.map(({ descriptor: { id, name, version } }) => {
      const used = enabled.includes(id) && !newest.has(id);
      newest.add(id);
      return { provider: id, name, version, used };
    });

    if (flags.json) {
      this.log(JSON.stringify(rows, null, 2));
      return;
    }
    if (!rows.length) {
      this.log('No provider modules on this computer.');
      return;
    }
    for (const { provider, version, used } of rows) {
      const state = used ? chalk.green('in use') : chalk.dim('not in use');
      this.log(`  ${chalk.bold(provider.padEnd(10))} ${version}  ${state}`);
    }
  }
}
