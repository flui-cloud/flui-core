import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterEntity, ClusterStatus } from '../entities/cluster.entity';
import { HostCommandService } from '../../../providers/core/host/host-command.service';
import { deriveHostTargets } from '../../../providers/core/host/host-targets';
import { WireGuardPeerService } from '../../networking/services/wireguard-peer.service';
import {
  FLUI_ACCESS_ABSENT,
  FLUI_ACCESS_OK,
  FLUI_ACCESS_UPDATED,
  buildFluiAccessScript,
  fluiAccessSources,
} from '../../networking/flui-access';
import { controlSeenAt } from '../../networking/control-seen-at';
import { liveControlWhere } from '../utils/live-control-cluster.util';

/** The control's addresses as they are now, read the same way for a boot script and for a running node. */
export async function readFluiAccessSources(
  clusters: Repository<ClusterEntity>,
  wgPeers: Pick<WireGuardPeerService, 'controlPeers'>,
): Promise<string[]> {
  const control = await clusters.findOne({
    where: liveControlWhere(),
    relations: ['nodes'],
    order: { createdAt: 'DESC' },
  });
  const peers = await wgPeers.controlPeers().catch(() => []);
  return fluiAccessSources(
    control,
    peers.map((p) => p.managementIp).filter((a): a is string => !!a),
  );
}

export interface FluiAccessResult {
  updated: number;
  unchanged: number;
  absent: number;
  failed: string[];
}

/**
 * Keeps every node's fail2ban from banning the control.
 *
 * The boot script writes the list once; this keeps it true when the control
 * gains a node or changes address, and brings it to nodes installed before it
 * existed.
 */
@Injectable()
export class FluiAccessReconciler {
  private readonly logger = new Logger(FluiAccessReconciler.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly wgPeers: WireGuardPeerService,
    private readonly hostCommand: HostCommandService,
  ) {}

  async reconcile(
    cluster: ClusterEntity,
    sources: string[],
  ): Promise<FluiAccessResult> {
    const seenAt = controlSeenAt(cluster);
    const script = buildFluiAccessScript(
      seenAt && !sources.includes(seenAt) ? [...sources, seenAt] : sources,
    );
    const result: FluiAccessResult = {
      updated: 0,
      unchanged: 0,
      absent: 0,
      failed: [],
    };
    for (const target of deriveHostTargets(cluster)) {
      try {
        const out = await this.hostCommand.apply(
          target,
          script,
          FLUI_ACCESS_OK,
        );
        if (out.includes(FLUI_ACCESS_ABSENT)) result.absent += 1;
        else if (out.includes(FLUI_ACCESS_UPDATED)) result.updated += 1;
        else result.unchanged += 1;
      } catch (err) {
        result.failed.push(`${target.host}: ${(err as Error).message}`);
      }
    }
    return result;
  }

  /** One cluster that cannot be reached does not hold back the others. */
  async reconcileAll(): Promise<void> {
    const sources = await readFluiAccessSources(this.clusters, this.wgPeers);
    if (!sources.length) return;
    const ready = await this.clusters.find({
      where: { status: ClusterStatus.READY },
      relations: ['nodes'],
    });
    for (const cluster of ready) {
      try {
        const r = await this.reconcile(cluster, sources);
        if (r.updated) {
          this.logger.log(
            `[access] ${cluster.name}: Flui's addresses kept out of SSH bans on ${r.updated} node(s)`,
          );
        }
        for (const f of r.failed) {
          this.logger.warn(`[access] ${cluster.name}: ${f}`);
        }
      } catch (err) {
        this.logger.warn(`[access] ${cluster.name}: ${(err as Error).message}`);
      }
    }
  }
}
