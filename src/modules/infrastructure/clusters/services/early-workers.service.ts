import { Injectable } from '@nestjs/common';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { CloudProvider } from '../../../providers/enums/cloud-provider.enum';
import {
  ClusterEntity,
  isControlClusterType,
} from '../entities/cluster.entity';
import { ClusterNodeEntity, NodeStatus } from '../entities/cluster-node.entity';
import { ClusterOrchestrationService } from './cluster-orchestration.service';
import { JoinHandOverService } from './join-hand-over.service';
import { joinTokensOf } from '../utils/join-tokens.util';
import {
  CreationCancelled,
  endTogether,
  keepGoing,
  StopCheck,
} from '../utils/cluster-lifecycle.util';
import { WORKERS_AT_ONCE } from '../utils/creation-time-limits.util';

interface Bought {
  nodes: ClusterNodeEntity[];
  /** Why the others were not bought. */
  error?: unknown;
}

export interface EarlyPurchase {
  /** Never rejects, so a first server that fails is not left with a loose promise. */
  settled: Promise<Bought>;
  /** Buys nothing more; what is being bought now still ends in `settled`. */
  stop(): void;
}

/**
 * The workers of a new cluster, bought while its first server is being made.
 * They prepare themselves meanwhile, so the wait for the provider and for the
 * system updates is paid once and not once per server in a row.
 */
@Injectable()
export class EarlyWorkersService {
  constructor(
    private readonly orchestration: ClusterOrchestrationService,
    private readonly joinHandOver: JoinHandOverService,
    private readonly encryptionService: EncryptionService,
  ) {}

  async startBuying(
    cluster: ClusterEntity,
    count: number,
    operationId: string,
    providerFirewallIds: string[],
    stopCheck: StopCheck = keepGoing,
  ): Promise<EarlyPurchase | null> {
    if (
      count < 1 ||
      cluster.provider === CloudProvider.BYOS ||
      isControlClusterType(cluster.clusterType)
    ) {
      return null;
    }
    await this.orchestration.prepareBootstrapKey(cluster);
    let stopped = false;
    const settled = this.buy(
      cluster,
      count,
      operationId,
      providerFirewallIds,
      async () => {
        if (stopped) throw new CreationCancelled('The creation stopped');
        await stopCheck();
      },
    );
    return {
      settled,
      stop: () => {
        stopped = true;
      },
    };
  }

  /**
   * Lets the bought servers in, a few at a time, then throws what went wrong
   * while buying the others: a server left waiting would give up on its own.
   */
  async join(
    cluster: ClusterEntity,
    purchase: EarlyPurchase,
    operationId: string,
    stopCheck: StopCheck = keepGoing,
  ): Promise<ClusterNodeEntity[]> {
    const { nodes, error } = await purchase.settled;
    if (error instanceof CreationCancelled) throw error;
    const joined: ClusterNodeEntity[] = [];
    for (const group of groupsOf(nodes)) {
      await stopCheck();
      joined.push(
        ...(await endTogether(
          group.map((node) =>
            this.joinOne(
              cluster,
              node,
              operationId,
              stopCheck,
              nodes.length === 1,
            ),
          ),
        )),
      );
    }
    if (error) throw error;
    return joined;
  }

  private async buy(
    cluster: ClusterEntity,
    count: number,
    operationId: string,
    providerFirewallIds: string[],
    stopCheck: StopCheck,
  ): Promise<Bought> {
    const nodes: ClusterNodeEntity[] = [];
    const indexes = Array.from({ length: count }, (_, i) => i + 1);
    try {
      for (const group of groupsOf(indexes)) {
        await stopCheck();
        const buying = group.map((index) =>
          this.orchestration.buyWorkerToJoinLater(
            cluster,
            index,
            { shape: cluster.nodeSize, zone: cluster.region },
            operationId,
            providerFirewallIds,
            null,
          ),
        );
        for (const one of await Promise.allSettled(buying)) {
          if (one.status === 'fulfilled') nodes.push(one.value);
        }
        await endTogether(buying);
      }
      return { nodes };
    } catch (error) {
      return { nodes, error };
    }
  }

  private async joinOne(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
    operationId: string,
    stopCheck: StopCheck,
    tailLog: boolean,
  ): Promise<ClusterNodeEntity> {
    if (node.status === NodeStatus.READY) return node;
    const masterIp = cluster.masterPrivateIp || cluster.masterIpAddress;
    if (!masterIp) throw new Error('Master IP address not set');
    if (cluster.metadata?.vnetConfig && !cluster.masterPrivateIp) {
      throw new Error(
        `The first server of ${cluster.name} has no private address, so no other server can join it over the private network`,
      );
    }
    const sayWhereToJoin = () =>
      this.joinHandOver.tell(
        cluster,
        node,
        {
          masterIp,
          ...joinTokensOf(cluster, 'agent', (sealed) =>
            this.encryptionService.decrypt(sealed),
          ),
          sharedStorageMasterIp:
            cluster.sharedStorageEnabled === false
              ? null
              : (cluster.masterPrivateIp ?? null),
        },
        stopCheck,
      );
    await sayWhereToJoin();
    return this.orchestration.awaitServerJoin(
      cluster,
      node,
      operationId,
      sayWhereToJoin,
      { k3sRole: 'agent', tailLog },
    );
  }
}

function groupsOf<T>(all: T[]): T[][] {
  return Array.from(
    { length: Math.ceil(all.length / WORKERS_AT_ONCE) },
    (_, i) => all.slice(i * WORKERS_AT_ONCE, (i + 1) * WORKERS_AT_ONCE),
  );
}
