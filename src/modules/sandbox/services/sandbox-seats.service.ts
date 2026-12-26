import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { isTemporaryNode } from '../../infrastructure/clusters/utils/temporary-node';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import {
  podKey,
  readMemoryInUse,
} from '../../infrastructure/shared/utils/memory-in-use.util';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../entities/sandbox-tenant.entity';
import { SandboxSeatLimit } from '../gate/sandbox-seat-limit';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';
import { seatsInMemory } from './sandbox-seats.core';

const CONTROL_PLANE = 'node-role.kubernetes.io/control-plane';

/** Reads the memory really in use where guests run, and keeps the number of spaces it allows. */
@Injectable()
export class SandboxSeatsService {
  constructor(
    @InjectRepository(SandboxTenantEntity)
    private readonly tenants: Repository<SandboxTenantEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
    private readonly limit: SandboxSeatLimit,
  ) {}

  /** The seats found, or null when the cluster did not say: the last number then stands until it ages out. */
  async measure(): Promise<number | null> {
    const clusterId = this.config.clusterId;
    if (!clusterId) return null;
    const cluster = await this.clusters.findOne({
      where: { id: clusterId },
      relations: ['nodes'],
    });
    if (!cluster?.kubeconfigEncrypted) return null;
    const seen = await readMemoryInUse(
      this.kubernetes,
      this.encryption.decrypt(cluster.kubeconfigEncrypted),
    );
    if (!seen) return null;

    const temporary = new Set(
      (cluster.nodes ?? []).filter(isTemporaryNode).map((n) => n.serverName),
    );
    const staying = seen.nodes.filter((node) => {
      const name = node.metadata?.name ?? '';
      const master = CONTROL_PLANE in (node.metadata?.labels ?? {});
      return (
        !temporary.has(name) &&
        !node.spec?.unschedulable &&
        (!master || this.config.allowMasterPlacement)
      );
    });
    const names = new Set(staying.map((node) => node.metadata?.name ?? ''));
    if (!names.size || [...names].some((name) => !seen.nodeUse.has(name))) {
      return null;
    }

    const held = await this.tenants.find({
      where: [
        { state: SandboxTenantState.CLAIMED, clusterId },
        { state: SandboxTenantState.CLEANING, clusterId },
        {
          state: In([
            SandboxTenantState.FAILED,
            SandboxTenantState.NEEDS_ATTENTION,
          ]),
          claimedAt: Not(IsNull()),
          clusterId,
        },
      ],
      select: { namespace: true },
    });
    const spaces = new Set(held.map((area) => area.namespace));
    const awake = new Map<string, number>();
    let elsewhereMi = 0;
    for (const pod of seen.pods) {
      const namespace = pod.metadata?.namespace ?? '';
      if (!spaces.has(namespace)) continue;
      const usedMi = seen.podUse.get(podKey(pod)) ?? 0;
      awake.set(namespace, (awake.get(namespace) ?? 0) + usedMi);
      if (!names.has(pod.spec?.nodeName ?? '')) elsewhereMi += usedMi;
    }

    const seats = seatsInMemory({
      occupied: spaces.size,
      allocatableMi: staying.reduce(
        (sum, node) =>
          sum +
          this.kubernetes.parseMemory(
            node.status?.allocatable?.['memory'] ?? '0',
          ),
        0,
      ),
      usedMi:
        [...names].reduce(
          (sum, name) => sum + (seen.nodeUse.get(name) ?? 0),
          0,
        ) + elsewhereMi,
      awakeMi: [...awake.values()],
      floorMi: this.kubernetes.parseMemory(this.config.quota.memoryRequest),
    });
    await this.limit.record(seats);
    return seats;
  }
}
