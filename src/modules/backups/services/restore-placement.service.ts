import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterNodeEntity } from '../../infrastructure/clusters/entities/cluster-node.entity';
import { hasNoWorker } from '../../infrastructure/clusters/utils/no-worker.util';
import { SandboxTenantEntity } from '../../sandbox/entities/sandbox-tenant.entity';

/** Whether a restored or copied database may run on the server Flui itself uses. */
@Injectable()
export class RestorePlacementService {
  constructor(
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
    @InjectRepository(SandboxTenantEntity)
    private readonly sandboxTenants: Repository<SandboxTenantEntity>,
  ) {}

  /** A restore asks nobody where to run: it goes there only when there is no other place. */
  async mayUseMaster(
    clusterId: string,
    userId: string | null,
  ): Promise<boolean> {
    if (
      userId &&
      (await this.sandboxTenants.exists({ where: { clusterId, userId } }))
    ) {
      return false;
    }
    return hasNoWorker(this.nodes, clusterId);
  }
}
