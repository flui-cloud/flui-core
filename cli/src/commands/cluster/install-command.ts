import { Args, Command } from '@oclif/core';
import chalk from 'chalk';
import { ApiClient } from '../../lib/api-client';
import { ConfigStorage } from '../../lib/config-storage';
import { resolveClusterRef } from '../../lib/resolve-cluster';

export default class ClusterInstallCommand extends Command {
  static readonly description =
    'Print the command that installs a cluster on your own server, while it is being created. Each run issues a new single-use command, valid for an hour.';

  static readonly examples = ['<%= config.bin %> <%= command.id %> edge'];

  static readonly args = {
    cluster: Args.string({
      description: 'Name or ID of the cluster being created on your server',
      required: true,
    }),
  };

  async run(): Promise<void> {
    const { args } = await this.parse(ClusterInstallCommand);
    const storage = new ConfigStorage();
    const api = new ApiClient({
      baseUrl: storage.getApiUrlOrThrow(),
      apiKey: storage.getApiKeyOrThrow(),
    });

    let ref: { id: string; name: string };
    try {
      ref = await resolveClusterRef(args.cluster);
    } catch (error: any) {
      this.error(error.message, { exit: 1 });
    }

    let issued: { command: string; expiresAt: string; host: string | null };
    try {
      issued = await api.post(
        `/infrastructure/clusters/${ref.id}/byos-master/install-command`,
        {},
      );
    } catch (error: any) {
      const message = error.response?.data?.message ?? error.message;
      this.error(String(message), { exit: 1 });
    }

    const where = issued.host ? chalk.bold(issued.host) : 'the server';
    console.log(
      `\n  Run this on ${where} as root (valid until ${issued.expiresAt}):\n`,
    );
    console.log(`    ${chalk.cyan(issued.command)}\n`);
    console.log(
      chalk.dim(
        '  It installs in the background; the creation continues by itself once it starts.\n',
      ),
    );
  }
}
