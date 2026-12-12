import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { HostCommandService } from 'src/modules/providers/core/host/host-command.service';
import { deriveNodeHostTarget } from 'src/modules/providers/core/host/host-targets';
import { ClusterEntity } from '../entities/cluster.entity';
import { ClusterNodeEntity, NodeType } from '../entities/cluster-node.entity';
import { BillingIntervalsService } from './billing-intervals.service';
import {
  GiveBackOutcome,
  giveBackResultOf,
  ownServerGiveBackCommand,
} from '../utils/own-server-give-back';

/** Removing the cluster software alone can take minutes on a busy server. */
const GIVE_BACK_TIMEOUT_MS = 15 * 60_000;

export interface GivenBackServer {
  name: string;
  host?: string;
  outcome: GiveBackOutcome | 'never-installed';
  problem?: string;
  left?: string[];
  passwordRuleKept?: boolean;
}

export class OwnServerGiveBackStopped extends Error {
  constructor(readonly servers: GivenBackServer[]) {
    const last = servers.at(-1);
    super(
      `Flui could not give back ${last?.name ?? 'a server'}: ${last?.problem ?? 'unknown problem'} ` +
        'The cluster keeps running on the servers not given back yet. Delete it again to retry, ' +
        'or delete it even if a server cannot be given back, then give that server back by hand (`flui cluster uninstall-command`).',
    );
  }
}

/**
 * Deleting a cluster on the person's own servers cannot delete the servers:
 * it gives them back. Each one is cleared of everything Flui put there, Flui's
 * way in last, and leaves the cluster's records only once that is done, so a
 * deletion stopped halfway resumes on the servers still to give back.
 */
@Injectable()
export class OwnServerGiveBackService {
  private readonly logger = new Logger(OwnServerGiveBackService.name);

  constructor(
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
    private readonly hostCommand: HostCommandService,
    private readonly billingIntervals: BillingIntervalsService,
  ) {}

  async giveBack(
    cluster: ClusterEntity,
    options: {
      force: boolean;
      onServer?: (
        server: GivenBackServer,
        done: number,
        total: number,
      ) => Promise<void>;
    },
  ): Promise<GivenBackServer[]> {
    const order = [...(cluster.nodes ?? [])].sort(
      (a, b) =>
        Number(a.nodeType === NodeType.MASTER) -
        Number(b.nodeType === NodeType.MASTER),
    );
    const servers: GivenBackServer[] = [];
    for (const node of order) {
      const server = await this.giveBackNode(cluster, node);
      servers.push(server);
      await options.onServer?.(server, servers.length, order.length);
      if (retryable(server) && !options.force) {
        throw new OwnServerGiveBackStopped(servers);
      }
      await this.billingIntervals.closeNodeIntervals(node.id);
      await this.nodes.remove(node);
    }
    return servers;
  }

  private async giveBackNode(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
  ): Promise<GivenBackServer> {
    const name = node.serverName;
    if (neverInstalled(node)) return { name, outcome: 'never-installed' };
    const target = deriveNodeHostTarget(cluster, node);
    if (!target) {
      return {
        name,
        outcome: 'failed',
        problem: 'Flui has no address to reach it.',
      };
    }
    const shell = target.user === 'root' ? 'sh' : 'sudo -n sh';
    try {
      const out = await this.hostCommand.run(
        target,
        ownServerGiveBackCommand(shell),
        { timeoutMs: GIVE_BACK_TIMEOUT_MS },
      );
      const result = giveBackResultOf(out);
      this.logger.log(`Own server ${name} (${target.host}): ${result.outcome}`);
      return { name, host: target.host, ...result };
    } catch (error) {
      this.logger.warn(
        `Own server ${name} (${target.host}) could not be given back: ${(error as Error).message}`,
      );
      return {
        name,
        host: target.host,
        outcome: 'failed',
        problem: `Flui could not reach it over SSH (${(error as Error).message}).`,
      };
    }
  }
}

/** Flui can still get in, so deleting again may finish the job; otherwise only the person can. */
function retryable(server: GivenBackServer): boolean {
  return (
    server.outcome === 'failed' ||
    (server.outcome === 'incomplete' && !!server.left?.includes('flui-access'))
  );
}

/** The install command was issued but never run: nothing of Flui is on the server. */
function neverInstalled(node: ClusterNodeEntity): boolean {
  const install = (
    node.metadata as
      | { byosInstall?: { preparedAt?: string; fetchedAt?: string } }
      | undefined
  )?.byosInstall;
  return !!install?.preparedAt && !install.fetchedAt;
}

/** What the deletion says at the end about the servers it gave back, and the ones to give back by hand. */
export function givenBackMessage(servers: GivenBackServer[]): string {
  const left = servers.filter(
    (s) => s.outcome === 'failed' || s.outcome === 'incomplete',
  );
  const parts = [
    left.length === 0
      ? `Cluster deleted; ${serversAre(servers.length)} given back.`
      : `Cluster deleted. Give back by hand, with \`flui cluster uninstall-command\`: ${left.map(serverLabel).join(', ')}.`,
  ];
  if (servers.some((s) => s.passwordRuleKept)) {
    parts.push(
      'SSH there still refuses passwords, as you chose: remove /etc/ssh/sshd_config.d/00-flui.conf and reload SSH to change that.',
    );
  }
  return parts.join(' ');
}

function serversAre(count: number): string {
  return count === 1 ? 'your server is' : `your ${count} servers are`;
}

function serverLabel(server: GivenBackServer): string {
  return server.host ? `${server.name} (${server.host})` : server.name;
}
