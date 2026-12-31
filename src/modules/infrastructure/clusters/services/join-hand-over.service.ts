import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../entities/cluster.entity';
import { ClusterNodeEntity } from '../entities/cluster-node.entity';
import { ClusterOrchestrationService } from './cluster-orchestration.service';
import { keepGoing, StopCheck } from '../utils/cluster-lifecycle.util';
import {
  JOIN_DETAILS_ALREADY_JOINED,
  JOIN_DETAILS_HANDED_OVER,
  JoinDetails,
  joinDetailsScript,
} from '../utils/join-details.util';

const ATTEMPTS = 60;
const INTERVAL_MS = 5_000;

/** Tells a server bought with its cluster, and waiting since, where to join. */
@Injectable()
export class JoinHandOverService {
  constructor(
    private readonly orchestration: ClusterOrchestrationService,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
  ) {}

  async tell(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
    details: JoinDetails,
    stopCheck: StopCheck = keepGoing,
  ): Promise<void> {
    const host = this.orchestration.nodeSshHost(cluster, node);
    if (!host) throw new Error(`${node.serverName} has no address to reach`);
    const access = this.orchestration.nodeCredentials(host);
    const script = joinDetailsScript(details);
    let lastError = '';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      await stopCheck();
      try {
        const out = await this.orchestration.execOnNode(
          host,
          access,
          script,
          20000,
        );
        if (
          out?.includes(JOIN_DETAILS_HANDED_OVER) ||
          out?.includes(JOIN_DETAILS_ALREADY_JOINED)
        ) {
          node.metadata = {
            ...node.metadata,
            joinToldAt: new Date().toISOString(),
          };
          await this.nodes.update(node.id, { metadata: node.metadata });
          return;
        }
        lastError = 'the server did not confirm';
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      await this.sleep(INTERVAL_MS);
    }
    throw new Error(
      `Could not tell ${node.serverName} where to join: ${lastError}`,
    );
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
