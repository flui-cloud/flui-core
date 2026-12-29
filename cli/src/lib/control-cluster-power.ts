import chalk from 'chalk';
import ora from 'ora';
import type { INestApplicationContext } from '@nestjs/common';
import type {
  ClusterEntity,
  ClusterStatus,
} from 'src/modules/infrastructure/clusters/entities/cluster.entity';
import { CliControlClusterService } from '../services/cli-control-cluster.service';
import { CliClusterRepository } from './repositories/cli-cluster.repository';
import type { ICloudProvider } from 'src/modules/providers/interfaces/cloud-provider.interface';

export interface ServerState {
  name: string;
  id: string;
  status: string;
}

export interface ServerStates {
  read: ServerState[];
  /** Servers the provider said nothing about: their state is not known. */
  unread: string[];
}

export async function readServerStates(
  provider: Pick<ICloudProvider, 'getServerDetailsAsDto'>,
  cluster: Pick<ClusterEntity, 'nodes'>,
): Promise<ServerStates> {
  const states: ServerStates = { read: [], unread: [] };
  for (const node of cluster.nodes) {
    const server = await provider
      .getServerDetailsAsDto(node.providerResourceId)
      .catch(() => null);
    if (server) {
      states.read.push({
        name: node.serverName,
        id: node.providerResourceId,
        status: server.status,
      });
    } else {
      states.unread.push(node.serverName);
    }
  }
  return states;
}

/** True only when every server was read: silence is not a state. */
export function everyServer(
  states: ServerStates,
  is: (status: string) => boolean,
): boolean {
  return (
    states.unread.length === 0 &&
    states.read.length > 0 &&
    states.read.every((s) => is(s.status))
  );
}

/** The control cluster with its servers, or null after saying what is missing. */
export async function findControlCluster(
  app: INestApplicationContext,
): Promise<ClusterEntity | null> {
  const spinner = ora('Finding cluster...').start();
  const cluster = await app.get(CliControlClusterService).getControlCluster();
  if (!cluster) {
    spinner.fail('No control cluster found');
    console.log(chalk.yellow('\n⚠️  No control cluster exists.\n'));
    console.log(`Create one with: ${chalk.cyan('flui env create')}\n`);
    return null;
  }
  if (!cluster.nodes?.length) {
    spinner.fail('No cluster nodes found');
    console.log(chalk.yellow('\n⚠️  Cluster has no nodes.\n'));
    return null;
  }
  spinner.succeed(`Found cluster with ${cluster.nodes.length} node(s)`);
  return cluster;
}

export async function showServerStates(
  provider: Pick<ICloudProvider, 'getServerDetailsAsDto'>,
  cluster: ClusterEntity,
): Promise<ServerStates> {
  const spinner = ora('Checking server states...').start();
  const states = await readServerStates(provider, cluster);
  if (states.read.length === 0) {
    spinner.fail('Could not read the state of any server');
    throw new Error(
      `${cluster.provider} did not return the servers of this cluster. Check its credentials and try again.`,
    );
  }
  if (states.unread.length > 0) {
    spinner.warn(`Could not read the state of ${states.unread.join(', ')}`);
  } else {
    spinner.succeed('Server states checked');
  }
  return states;
}

export function showCluster(cluster: ClusterEntity): void {
  console.log(chalk.cyan('\n📋 Cluster Information:\n'));
  console.log(`   ${chalk.bold('Name:')}   ${cluster.name}`);
  console.log(`   ${chalk.bold('ID:')}     ${cluster.id}`);
  console.log(`   ${chalk.bold('Nodes:')}  ${cluster.nodes.length}`);
  console.log(`   ${chalk.bold('Region:')} ${cluster.region}\n`);
}

/** Runs one power action on each server and counts how each one went. */
export async function switchServers(
  servers: ServerState[],
  action: {
    doing: string;
    done: string;
    failed: string;
    already: string;
    skip: (server: ServerState) => boolean;
    run: (id: string) => Promise<void>;
  },
): Promise<{ changed: number; failed: number }> {
  const count = { changed: 0, failed: 0 };
  for (const server of servers) {
    if (action.skip(server)) {
      console.log(chalk.dim(`   ${server.name} - ${action.already}`));
      continue;
    }
    const spinner = ora(`${action.doing} ${server.name}...`).start();
    try {
      await action.run(server.id);
      spinner.succeed(`${server.name} ${action.done}`);
      count.changed++;
    } catch (error) {
      spinner.fail(`${action.failed} ${server.name}: ${error.message}`);
      count.failed++;
    }
  }
  return count;
}

export async function saveClusterStatus(
  app: INestApplicationContext,
  cluster: ClusterEntity,
  status: ClusterStatus,
): Promise<void> {
  const spinner = ora('Updating cluster status...').start();
  cluster.status = status;
  await app.get(CliClusterRepository).save(cluster);
  spinner.succeed(`Cluster status updated to ${status}`);
}
