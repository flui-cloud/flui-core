import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { resolveClusterRef } from '../../../lib/resolve-cluster';
import { CliAppService } from '../../../lib/services/cli-app.service';
import { printNodeMaintenance } from '../../../lib/node-maintenance-view';

export default class EnvMaintenanceUpdates extends Command {
  static readonly description =
    "Turn the operating system's own security updates on or off on every node of a cluster. Off is reported by the alerts as long as it lasts.";

  static readonly args = {
    state: Args.string({ options: ['on', 'off'], required: true }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description: 'Cluster name or ID (default: auto-detect)',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(EnvMaintenanceUpdates);
    const cluster = await resolveClusterRef(flags.cluster);
    const service = await CliAppService.create(cluster.id);
    const view = await service.setSecurityUpdates(
      cluster.id,
      args.state === 'on',
    );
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
