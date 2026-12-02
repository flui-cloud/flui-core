import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { resolveClusterRef } from '../../../lib/resolve-cluster';
import { CliAppService } from '../../../lib/services/cli-app.service';
import { printNodeMaintenance } from '../../../lib/node-maintenance-view';

export default class EnvMaintenanceNodes extends Command {
  static readonly description =
    "Each node's operating system: whether it installs security updates, whether it waits for a reboot and since when, and its last boot";

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description: 'Cluster name or ID (default: auto-detect)',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(EnvMaintenanceNodes);
    const cluster = await resolveClusterRef(flags.cluster);
    const service = await CliAppService.create(cluster.id);
    const view = await service.nodeMaintenance(cluster.id);
    if (flags.json) {
      this.log(JSON.stringify(view, null, 2));
      return;
    }
    this.log('');
    this.log(`  ${chalk.bold(cluster.name)}`);
    printNodeMaintenance(view);
    this.log('');
  }
}
