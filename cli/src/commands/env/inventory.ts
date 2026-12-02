import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { getNestApp, closeNestApp } from '../../lib/nest-app';
import {
  openControlPlane,
  printControlPlaneError,
} from '../../lib/control-plane-api';
import type { ClusterInventory } from 'src/modules/security/security-inventory.service';
import { printContextBanner } from '../../lib/context-banner';

export default class EnvInventory extends Command {
  static readonly description =
    'List every container running on the environment, grouped as platform, ' +
    'system, catalog or customer, with the image it asked for and the digest ' +
    'its node runs. One line per component and build, however many replicas run it.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --group catalog',
    '<%= config.bin %> <%= command.id %> --json',
  ];

  static readonly flags = {
    group: Flags.string({
      description: 'Only one group',
      options: ['platform', 'system', 'catalog', 'customer'],
    }),
    json: Flags.boolean({ description: 'Print the inventory as JSON' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(EnvInventory);
    if (!flags.json) printContextBanner();
    const spinner = flags.json
      ? null
      : ora('Reading what runs on the environment...').start();
    try {
      const { cluster, api } = await openControlPlane(await getNestApp());
      const inventory = await api.get<ClusterInventory>(
        `/infrastructure/clusters/${cluster.id}/inventory`,
      );
      const items = flags.group
        ? inventory.items.filter((i) => i.group === flags.group)
        : inventory.items;
      spinner?.succeed(
        `${items.length} components on ${inventory.clusterName}`,
      );
      if (flags.json) {
        console.log(JSON.stringify({ ...inventory, items }, null, 2));
        return;
      }
      let group = '';
      for (const item of items) {
        if (item.group !== group) {
          group = item.group;
          console.log(chalk.cyan(`\n${group}`));
        }
        const digest = item.digest
          ? item.digest.slice(7, 19)
          : chalk.dim('not started');
        const replicas = chalk.dim(`×${item.pods}`);
        console.log(
          `  ${item.namespace}/${item.component} ${chalk.dim(item.container)}  ${item.image}  ${digest}  ${replicas}`,
        );
      }
    } catch (error) {
      spinner?.fail('Failed to read the inventory');
      printControlPlaneError(error);
      this.exit(1);
    } finally {
      await closeNestApp();
    }
  }
}
