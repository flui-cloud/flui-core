import { Command } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { getNestApp, closeNestApp } from '../../lib/nest-app';
import { CloudProvider } from 'src/modules/providers/enums/cloud-provider.enum';
import { ProviderFactory } from 'src/modules/providers/core/factories/provider.factory';
import { ClusterStatus } from 'src/modules/infrastructure/clusters/entities/cluster.entity';
import {
  everyServer,
  findControlCluster,
  saveClusterStatus,
  showCluster,
  showServerStates,
  switchServers,
} from '../../lib/control-cluster-power';
import { isOff } from 'src/modules/infrastructure/clusters/utils/server-power.util';
import { costWhileStopped } from 'src/modules/infrastructure/clusters/costs/provider-billing';
import { printContextBanner } from '../../lib/context-banner';

export default class EnvStop extends Command {
  static readonly description =
    'Shut down the control cluster servers, keeping their data';

  static readonly examples = ['<%= config.bin %> <%= command.id %>'];

  async run(): Promise<void> {
    printContextBanner();
    const spinner = ora('Initializing...').start();

    try {
      const app = await getNestApp();
      spinner.succeed('Initialized');

      console.log(chalk.cyan('\n💤 Stopping Control Cluster\n'));

      const cluster = await findControlCluster(app);
      if (!cluster) return;

      const provider = app
        .get(ProviderFactory)
        .getProvider(cluster.provider as CloudProvider);
      if (!provider.powerOffServer) {
        throw new Error(`Flui cannot stop servers on ${cluster.provider}.`);
      }

      const states = await showServerStates(provider, cluster);
      if (everyServer(states, isOff)) {
        console.log(
          chalk.yellow('\n⚠️  All cluster servers are already stopped.\n'),
        );
        console.log(`   ${costWhileStopped(cluster.provider)}\n`);
        if (cluster.status !== ClusterStatus.STOPPED) {
          await saveClusterStatus(app, cluster, ClusterStatus.STOPPED);
        }
        console.log(`\n   To restart them, run:`);
        console.log(`   ${chalk.cyan('flui env restart')}\n`);
        return;
      }

      showCluster(cluster);
      const { changed, failed } = await switchServers(states.read, {
        doing: 'Powering off',
        done: 'powered off',
        failed: 'Failed to power off',
        already: 'already stopped',
        skip: (server) => isOff(server.status),
        run: (id) => provider.powerOffServer(id),
      });

      const stillOn = failed + states.unread.length;
      if (stillOn > 0) {
        throw new Error(
          `${stillOn} server(s) may still be running. Run ${chalk.cyan('flui env stop')} again.`,
        );
      }
      console.log(
        chalk.green(`\n✅ Successfully stopped ${changed} server(s)\n`),
      );
      await saveClusterStatus(app, cluster, ClusterStatus.STOPPED);

      console.log(chalk.cyan('💰 Costs:\n'));
      console.log(`   ${costWhileStopped(cluster.provider)}\n`);

      console.log(chalk.cyan('📦 Data Persistence:\n'));
      console.log('   All data is preserved:');
      console.log('   ✓ PostgreSQL databases');
      console.log('   ✓ Redis data');
      console.log('   ✓ Prometheus metrics (last 7 days)');
      console.log('   ✓ Loki logs (last 7 days)');
      console.log('   ✓ Grafana dashboards and settings\n');

      console.log(chalk.cyan('🔄 Restart:\n'));
      console.log('   To start the servers again, run:');
      console.log(`   ${chalk.cyan('flui env restart')}`);
      console.log(
        `\n   Or check status with: ${chalk.cyan('flui env status')}\n`,
      );
    } catch (error) {
      spinner.fail('Failed to stop environment');
      console.log(chalk.red('\n❌ Error:\n'));

      if (error instanceof Error) {
        console.log(`   ${error.message}\n`);
      } else {
        console.log(`   ${String(error)}\n`);
      }

      this.exit(1);
    } finally {
      await closeNestApp();
    }
  }
}
