import { Command } from '@oclif/core';
import chalk from 'chalk';
import ora from 'ora';
import { getNestApp, closeNestApp } from '../../lib/nest-app';
import { CliControlClusterService } from '../../services/cli-control-cluster.service';
import { CloudProvider } from 'src/modules/providers/enums/cloud-provider.enum';
import { ProviderFactory } from 'src/modules/providers/core/factories/provider.factory';
import {
  ClusterEntity,
  ClusterStatus,
} from 'src/modules/infrastructure/clusters/entities/cluster.entity';
import {
  everyServer,
  findControlCluster,
  saveClusterStatus,
  showCluster,
  showServerStates,
  switchServers,
} from '../../lib/control-cluster-power';
import {
  isOff,
  isRunning,
} from 'src/modules/infrastructure/clusters/utils/server-power.util';
import { printContextBanner } from '../../lib/context-banner';

export default class EnvRestart extends Command {
  static readonly description = 'Restart stopped control cluster servers';

  static readonly examples = ['<%= config.bin %> <%= command.id %>'];

  async run(): Promise<void> {
    printContextBanner();
    const spinner = ora('Initializing...').start();

    try {
      const app = await getNestApp();
      spinner.succeed('Initialized');

      console.log(chalk.cyan('\n🔄 Restarting Control Cluster\n'));

      const cluster = await findControlCluster(app);
      if (!cluster) return;

      if (cluster.status === ClusterStatus.READY) {
        console.log(chalk.yellow('\n⚠️  Cluster is already running.\n'));
        console.log(`   Check status with: ${chalk.cyan('flui env status')}\n`);
        return;
      }

      const provider = app
        .get(ProviderFactory)
        .getProvider(cluster.provider as CloudProvider);
      if (!provider.powerOnServer) {
        throw new Error(`Flui cannot start servers on ${cluster.provider}.`);
      }

      const states = await showServerStates(provider, cluster);
      if (everyServer(states, isRunning)) {
        console.log(
          chalk.yellow('\n⚠️  All cluster servers are already running.\n'),
        );
        await saveClusterStatus(app, cluster, ClusterStatus.READY);
        console.log(
          `\n   Check status with: ${chalk.cyan('flui env status')}\n`,
        );
        return;
      }

      showCluster(cluster);
      const { changed, failed } = await switchServers(states.read, {
        doing: 'Powering on',
        done: 'powered on',
        failed: 'Failed to power on',
        already: 'already running',
        skip: (server) => !isOff(server.status),
        run: (id) => provider.powerOnServer(id),
      });

      const stillOff = failed + states.unread.length;
      if (stillOff > 0) {
        throw new Error(
          `${stillOff} server(s) may still be off. Run ${chalk.cyan('flui env restart')} again.`,
        );
      }
      if (changed > 0) {
        console.log(
          chalk.green(`\n✅ Successfully started ${changed} server(s)\n`),
        );
        await this.waitForServices(app.get(CliControlClusterService), cluster);
        await saveClusterStatus(app, cluster, ClusterStatus.READY);
      }

      console.log(chalk.cyan('\n🔗 Next Steps:\n'));
      console.log(`   Check cluster status: ${chalk.cyan('flui env status')}`);
      console.log(`   View endpoints and credentials\n`);
    } catch (error) {
      spinner.fail('Failed to restart environment');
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

  private async waitForServices(
    control: CliControlClusterService,
    cluster: ClusterEntity,
  ): Promise<void> {
    const boot = ora('Waiting for servers to boot...').start();
    await this.sleep(10_000);
    boot.succeed('Servers should be booting');

    console.log(chalk.cyan('\n⏳ Waiting for services to be ready...\n'));
    console.log(chalk.dim('   This may take 1-2 minutes...\n'));

    const maxAttempts = 24;
    const spinner = ora('Checking services...').start();
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      spinner.text = `Checking services (attempt ${attempt}/${maxAttempts})...`;
      if (await this.areServicesReady(control, cluster)) {
        spinner.succeed('All services are ready!');
        return;
      }
      if (attempt < maxAttempts) await this.sleep(5_000);
    }
    spinner.warn('Services are taking longer than expected to start.');
    console.log(
      chalk.dim('   They may still be initializing. Check again with:'),
    );
    console.log(`   ${chalk.cyan('flui env status')}\n`);
  }

  private async areServicesReady(
    control: CliControlClusterService,
    cluster: ClusterEntity,
  ): Promise<boolean> {
    const health = await control
      .checkObservabilityServices(
        cluster.masterIpAddress,
        cluster.nipHostnameToken,
      )
      .catch(() => null);
    return (
      health?.prometheus === 'healthy' &&
      health.grafana === 'healthy' &&
      health.loki === 'healthy'
    );
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
