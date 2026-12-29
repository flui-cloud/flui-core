import { Args, Command, Flags } from '@oclif/core';
import { ModulePackageError } from 'src/modules/providers/module-host/module-library';
import {
  cliModuleLibrary,
  cliSettings,
} from '../../../lib/cli-provider-modules';

export default class ProviderModuleInstall extends Command {
  static readonly description =
    'Install a provider module on this computer from a file you downloaded. Flui runs it only if its SHA-256 digest is the one you give.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> ./flui-provider-ovh-darwin-arm64.gz --sha256 <digest>',
  ];

  static readonly args = {
    file: Args.string({ description: 'The module (.gz)', required: true }),
  };

  static readonly flags = {
    sha256: Flags.string({
      description: 'The digest published next to the module',
      required: true,
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ProviderModuleInstall);
    try {
      const { descriptor } = await cliModuleLibrary(cliSettings()).install(
        args.file,
        flags.sha256,
      );
      this.log(`${descriptor.name} ${descriptor.version} is installed.`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') this.error(`There is no file at ${args.file}.`);
      if (error instanceof ModulePackageError) this.error(error.message);
      throw error;
    }
  }
}
