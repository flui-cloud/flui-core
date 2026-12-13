import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { In, Repository } from 'typeorm';
import {
  ClusterEntity,
  ClusterStatus,
  ClusterType,
} from '../../clusters/entities/cluster.entity';
import { WireGuardReconciler } from '../services/wireguard-reconciler.service';
import { WireGuardHubService } from '../services/wireguard-hub.service';
import { FluiNetworkBellService } from '../services/flui-network-bell.service';
import { WireGuardLinkService } from '../services/wireguard-link.service';
import { managementNetworkOn } from '../management-network.state';

/**
 * Brings every cluster's overlay back to its desired state on a loop.
 *
 * A periodic sweep rather than a hook on each lifecycle event, because
 * `reconcileCluster` is idempotent by construction and the events that would
 * need hooking are more numerous than they first appear: a node created, a node
 * removed, a node rebooted with a new public IP, a key rotated, an autoscale
 * that half-succeeded, a host that was unreachable during the last pass. One
 * loop covers all of them and cannot forget one; six hooks would eventually
 * disagree with each other.
 *
 * Off while the Flui network is switched off — and a no-op besides on installations whose
 * clusters all share a private network, since none of them need the overlay.
 */
@Injectable()
export class WireGuardReconciliationScheduler {
  private readonly logger = new Logger(WireGuardReconciliationScheduler.name);
  private running = false;
  private queue: Promise<unknown> = Promise.resolve();
  private inFlight = 0;

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly reconciler: WireGuardReconciler,
    private readonly hub: WireGuardHubService,
    private readonly bell: FluiNetworkBellService,
    @Optional() private readonly links?: WireGuardLinkService,
  ) {}

  @Cron(process.env.FLUI_WG_RECONCILE_CRON || CronExpression.EVERY_10_MINUTES)
  async tick(): Promise<void> {
    if (!managementNetworkOn()) return;
    // SSH to every node of every cluster is not quick; overlapping ticks would
    // fight over the same interfaces.
    if (this.running) return;
    this.running = true;
    try {
      await this.serially(() => this.reconcileAll());
    } catch (err: any) {
      this.logger.error(`[wg-reconcile] tick failed: ${err?.message ?? err}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * One cluster failing must not stop the others: an unreachable host is the
   * ordinary case this loop exists to recover from, not a reason to abandon the
   * pass.
   */
  async reconcileAll(): Promise<void> {
    // Before the hub's config is rendered, so the members of a destroyed
    // cluster leave it in this pass rather than lingering until the next one.
    try {
      await this.hub.revokeOrphanPeers();
    } catch (err: any) {
      this.logger.error(
        `[wg-reconcile] withdrawing departed peers failed: ${err?.message ?? err}`,
      );
    }

    // Then the control, every node of it, and not conditionally: members dial
    // each control node, so until their ends are up there is no overlay for
    // any member to join. The workload pass below writes every member a peer
    // per control node, which is what carries a control node added or removed
    // since the last pass to the members. A failure here is
    // logged and the pass continues — the workload loop below refuses on its
    // own when the control has no key, and one unreachable control should not
    // also cost the diagnostics the rest of the pass produces.
    const quiet = await this.reconcileControlEnd();

    // Before the clusters, so a link whose node left is out of the configs
    // this same pass writes.
    if (this.links) await this.sweepLinks(this.links);

    const clusters = await this.clusters.find({
      where: {
        clusterType: In([ClusterType.WORKLOAD]),
        status: ClusterStatus.READY,
      },
    });

    // A cluster whose tunnel just went quiet is repaired before the rest.
    const ordered = [
      ...clusters.filter((c) => quiet.has(c.id)),
      ...clusters.filter((c) => !quiet.has(c.id)),
    ];
    for (const cluster of ordered) await this.reconcileOne(cluster);
  }

  /**
   * One cluster, now rather than at the next sweep: a node that has just
   * installed dials the control with a key it made itself, and the control
   * learns that key only here. Never throws.
   */
  async reconcileNow(
    cluster: Pick<ClusterEntity, 'id' | 'name'>,
  ): Promise<void> {
    if (!managementNetworkOn()) return;
    await this.serially(() => this.reconcileOne(cluster)).catch(
      () => undefined,
    );
  }

  private async reconcileOne(
    cluster: Pick<ClusterEntity, 'id' | 'name'>,
  ): Promise<void> {
    try {
      const result = await this.reconciler.reconcileCluster(cluster.id);
      const touched =
        result.enrolled +
        result.applied +
        result.revoked +
        result.failed.length;
      if (touched > 0) {
        this.logger.log(
          `[wg-reconcile] ${cluster.name}: ${result.enrolled} enrolled, ` +
            `${result.applied} applied, ${result.revoked} revoked, ` +
            `${result.failed.length} failed, ${result.unsupported} unsupported`,
        );
      }
      for (const failure of result.failed) {
        this.logger.warn(
          `[wg-reconcile] ${cluster.name}/${failure.host}: ${failure.error}`,
        );
      }
    } catch (err: any) {
      this.logger.error(
        `[wg-reconcile] ${cluster.name} failed: ${err?.message ?? err}`,
      );
    }
  }

  /** The sweep and a single cluster's pass write the same interfaces: one at a time. */
  private serially<T>(work: () => Promise<T>): Promise<T> {
    const next = this.inFlight === 0 ? work() : this.queue.then(work, work);
    this.inFlight += 1;
    this.queue = next
      .catch(() => undefined)
      .finally(() => {
        this.inFlight -= 1;
      });
    return next;
  }

  /** The clusters whose tunnel went quiet in this pass, repaired first. */
  private async reconcileControlEnd(): Promise<Set<string>> {
    let quiet = new Set<string>();
    try {
      const control = await this.hub.ensureControlEnd();
      if (control) {
        const wentQuiet = control.transitions.filter(
          (t) => t.kind === 'went-quiet',
        );
        quiet = new Set(wentQuiet.map((t) => t.peer.clusterId));
        for (const t of wentQuiet) {
          this.logger.warn(
            `[wg-reconcile] ${t.peer.managementIp} (cluster ${t.peer.clusterId}) went quiet — repairing it first`,
          );
        }
        await this.bell.ring(control.transitions);
      }
      if (!control) {
        this.logger.warn(
          `[wg-reconcile] the control cluster has no end of the overlay — ` +
            `members cannot enrol until it does`,
        );
      } else {
        for (const node of (control.nodes ?? []).filter((n) => !n.applied)) {
          this.logger.warn(
            `[wg-reconcile] control node ${node.host}${node.primary ? ' (master)' : ''} ` +
              `${node.address ? `at ${node.address} ` : ''}not converged: ${node.error ?? 'its config was not applied'}`,
          );
        }
      }
    } catch (err: any) {
      this.logger.error(
        `[wg-reconcile] control end failed: ${err?.message ?? err}`,
      );
    }
    return quiet;
  }

  private async sweepLinks(links: WireGuardLinkService): Promise<void> {
    try {
      const swept = await links.sweep();
      if (swept.closed || swept.pending) {
        this.logger.log(
          `[wg-reconcile] temporary links: ${swept.closed} closed, ${swept.pending} still closing`,
        );
      }
    } catch (err: any) {
      this.logger.error(
        `[wg-reconcile] temporary links sweep failed: ${err?.message ?? err}`,
      );
    }
  }
}
