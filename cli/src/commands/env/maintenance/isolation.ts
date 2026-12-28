import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { printNodeMaintenance } from '../../../lib/node-maintenance-view';
import { confirmPrompt } from '../../../lib/prompts';
import { resolveClusterRef } from '../../../lib/resolve-cluster';
import { CliAppService } from '../../../lib/services/cli-app.service';

const WHAT_CHANGES = {
  on: 'Applications on the same server stop reaching each other over local IPv6 addresses. IPv4 traffic stays as it is, and nothing restarts.',
  off: 'Applications on the same server can reach each other again over local IPv6 addresses, whatever their network rules say.',
};

export default class EnvMaintenanceIsolation extends Command {
  static readonly description =
    'Keep applications on the same server apart over IPv6 as well, on every server of a cluster. New clusters have it on; an older one gets it only when you turn it on here.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> on --cluster workload-1',
    '<%= config.bin %> <%= command.id %> off --cluster workload-1',
  ];

  static readonly args = {
    state: Args.string({ options: ['on', 'off'], required: true }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description: 'Cluster name or ID (default: auto-detect)',
    }),
    yes: Flags.boolean({
      char: 'y',
      default: false,
      description: 'Do not ask for confirmation',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(EnvMaintenanceIsolation);
    const state = args.state as 'on' | 'off';
    const cluster = await resolveClusterRef(flags.cluster);
    if (!flags.yes) {
      if (flags.json || !process.stdin.isTTY) {
        this.error(
          `${WHAT_CHANGES[state]} Pass --yes to confirm it for ${cluster.name}.`,
          { exit: 1 },
        );
      }
      this.log(`\n  ${WHAT_CHANGES[state]}`);
      const agreed = await confirmPrompt(
        chalk.yellow(`  Turn it ${state} on every server of ${cluster.name}?`),
        false,
      );
      if (!agreed) {
        this.log('  Nothing changed.');
        return;
      }
    }
    const service = await CliAppService.create(cluster.id);
    const view = await service.setServerIsolation(cluster.id, state === 'on');
    if (flags.json) {
      this.log(JSON.stringify(view, null, 2));
      return;
    }
    this.log('');
    this.log(`  ${chalk.bold(cluster.name)}`);
    printNodeMaintenance(view);
    this.log(
      chalk.dim(
        '\n  Each server reports what it finds within a few minutes: flui env maintenance nodes',
      ),
    );
    this.log('');
  }
}
