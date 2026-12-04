import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThan, Not, Repository } from 'typeorm';
import { ClusterNodeEntity } from '../../infrastructure/clusters/entities/cluster-node.entity';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { AlertEventEntity } from '../../observability/entities/alert-event.entity';
import {
  AlertEventsService,
  IncomingAlert,
} from '../../observability/services/alert-events.service';
import { AlertRoutingService } from '../../observability/services/alert-routing.service';
import { PrometheusQueryService } from '../../observability/services/prometheus-query.service';
import {
  NodeSignIns,
  WITHOUT_CERTIFICATE_DAYS,
} from '../security-overview.core';
import { NodeAccessAddressEntity } from './node-access-address.entity';
import {
  LOGIN_ATTEMPTS_ALERT,
  NEW_ADDRESS_ALERT,
  NEW_ADDRESS_FINGERPRINT,
  SSH_LOGINS_SERIES,
  WITHOUT_CERTIFICATE_ALERT,
  addressKey,
  planSightings,
  sightingsOf,
} from './node-access.core';

const NEW_ADDRESSES_SHOWN = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Remembers where people sign in to the nodes from, and raises one alert the
 * first time a certificate signs in from a public address a cluster has not
 * seen. The episode stays open, repeated each round so it is not taken for a
 * lost resolve, until somebody marks the address as known.
 */
@Injectable()
export class NodeAccessService {
  private readonly logger = new Logger(NodeAccessService.name);
  private running = false;

  constructor(
    @InjectRepository(NodeAccessAddressEntity)
    private readonly addresses: Repository<NodeAccessAddressEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
    @InjectRepository(AlertEventEntity)
    private readonly events: Repository<AlertEventEntity>,
    private readonly metrics: PrometheusQueryService,
    private readonly alerts: AlertEventsService,
    private readonly routing: AlertRoutingService,
  ) {}

  @Cron(process.env.FLUI_NODE_ACCESS_CRON || '*/2 * * * *')
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.sync();
    } catch (error) {
      this.logger.warn(
        `Sign-in addresses not read: ${(error as Error).message}`,
      );
    } finally {
      this.running = false;
    }
  }

  async sync(now: Date = new Date()): Promise<void> {
    const clusters = await this.liveClusters();
    const response = await this.metrics.queryInstant(SSH_LOGINS_SERIES);
    const sightings = sightingsOf(response?.data?.result ?? []).filter((s) =>
      clusters.has(s.clusterId),
    );
    const existing = sightings.length
      ? await this.addresses.find({
          where: {
            clusterId: In([...new Set(sightings.map((s) => s.clusterId))]),
            address: In([...new Set(sightings.map((s) => s.address))]),
          },
        })
      : [];
    const plan = planSightings(sightings, existing, await this.ownAddresses());

    for (const { sighting, known } of plan.added) {
      await this.addresses
        .createQueryBuilder()
        .insert()
        .values({
          clusterId: sighting.clusterId,
          address: sighting.address,
          firstSeenAt: now,
          lastSeenAt: now,
          lastNode: sighting.node,
          lastUser: sighting.user,
          known,
          knownAt: known ? now : null,
        })
        .orIgnore()
        .execute();
    }
    for (const { id, sighting } of plan.seen) {
      await this.addresses.update(id, {
        lastSeenAt: now,
        lastNode: sighting.node,
        lastUser: sighting.user,
      });
    }
    await this.announce(plan.announce, clusters, now);
  }

  /**
   * Opens an episode for each unknown address a certificate just signed in
   * from, and repeats every episode still open whose address is still unknown;
   * one whose address became known in the meantime is closed.
   */
  private async announce(
    keys: string[],
    clusters: Map<string, string>,
    now: Date,
  ): Promise<void> {
    const open = await this.alerts.openEpisodes(NEW_ADDRESS_FINGERPRINT);
    const openIds = [...open.keys()].map((f) =>
      f.slice(NEW_ADDRESS_FINGERPRINT.length),
    );
    const wanted = new Set(keys);
    if (!openIds.length && !wanted.size) return;
    const rows = await this.addresses.find({
      where: [
        ...(openIds.length ? [{ id: In(openIds) }] : []),
        ...[...wanted].map((key) => {
          const [clusterId, address] = key.split('|');
          return { clusterId, address };
        }),
      ],
    });
    const batch: IncomingAlert[] = [];
    for (const row of rows) {
      const fingerprint = `${NEW_ADDRESS_FINGERPRINT}${row.id}`;
      const startsAt = open.get(fingerprint);
      const isNews = wanted.has(addressKey(row.clusterId, row.address));
      if (row.known) {
        if (startsAt) batch.push(this.episode(row, clusters, startsAt, now));
      } else if (startsAt || isNews) {
        batch.push(this.episode(row, clusters, startsAt ?? now));
      }
    }
    await this.raise(batch);
  }

  /** Marks the address as known and closes the alert it opened, if any. */
  async markKnown(
    id: string,
    by: string,
    now: Date = new Date(),
  ): Promise<NodeAccessAddressEntity> {
    const row = await this.addresses.findOne({ where: { id } });
    if (!row) throw new NotFoundException('No such sign-in address');
    if (!row.known) {
      row.known = true;
      row.knownAt = now;
      row.knownBy = by;
      await this.addresses.save(row);
    }
    const fingerprint = `${NEW_ADDRESS_FINGERPRINT}${row.id}`;
    const startsAt = (await this.alerts.openEpisodes(fingerprint)).get(
      fingerprint,
    );
    if (startsAt) {
      await this.raise([
        this.episode(row, await this.liveClusters(), startsAt, now),
      ]);
    }
    return row;
  }

  /** What the Access block shows of the sign-ins to the nodes. */
  async signIns(now: Date = new Date()): Promise<NodeSignIns> {
    const clusters = await this.liveClusters();
    const [unknown, recent, failing] = await Promise.all([
      this.addresses.find({
        where: { known: false },
        order: { lastSeenAt: 'DESC' },
        take: NEW_ADDRESSES_SHOWN,
      }),
      this.events.find({
        where: {
          alertname: WITHOUT_CERTIFICATE_ALERT,
          startsAt: MoreThan(
            new Date(now.getTime() - WITHOUT_CERTIFICATE_DAYS * DAY_MS),
          ),
        },
        order: { startsAt: 'DESC' },
      }),
      this.events.find({
        where: { alertname: LOGIN_ATTEMPTS_ALERT, status: 'firing' },
        order: { startsAt: 'DESC' },
      }),
    ]);
    const clusterOf = (e: AlertEventEntity) =>
      clusters.get(e.clusterId ?? e.labels?.cluster_id ?? '') ??
      e.labels?.cluster_name ??
      '';
    return {
      withoutCertificate: recent.map((e) => ({
        cluster: clusterOf(e),
        node: e.labels?.hostname ?? e.nodeInstance ?? '',
        user: e.labels?.user ?? '',
        address: e.labels?.source_ip ?? '',
        at: e.startsAt.toISOString(),
        open: e.status === 'firing',
      })),
      newAddresses: unknown
        .filter((row) => clusters.has(row.clusterId))
        .map((row) => ({
          id: row.id,
          cluster: clusters.get(row.clusterId) ?? '',
          node: row.lastNode,
          user: row.lastUser,
          address: row.address,
          firstSeenAt: row.firstSeenAt.toISOString(),
          lastSeenAt: row.lastSeenAt.toISOString(),
        })),
      failedAttempts: failing.map((e) => ({
        cluster: clusterOf(e),
        node: e.labels?.hostname ?? e.nodeInstance ?? '',
        since: e.startsAt.toISOString(),
      })),
    };
  }

  private episode(
    row: NodeAccessAddressEntity,
    clusters: Map<string, string>,
    startsAt: Date,
    resolvedAt?: Date,
  ): IncomingAlert {
    const cluster = clusters.get(row.clusterId) ?? row.clusterId;
    return {
      fingerprint: `${NEW_ADDRESS_FINGERPRINT}${row.id}`,
      status: resolvedAt ? 'resolved' : 'firing',
      startsAt,
      endsAt: resolvedAt ?? null,
      alertname: NEW_ADDRESS_ALERT,
      severity: 'warning',
      fluiKind: 'node',
      clusterId: row.clusterId,
      nodeInstance: row.lastNode,
      labels: {
        alertname: NEW_ADDRESS_ALERT,
        cluster_id: row.clusterId,
        cluster_name: cluster,
        hostname: row.lastNode,
        user: row.lastUser,
        source_ip: row.address,
      },
      annotations: {
        summary: `${row.lastUser} signed in to ${row.lastNode} from an address ${cluster} has not seen before`,
        description: `A certificate of Flui's CA signed in from ${row.address}. If that was you or someone on your team, mark the address as known on the Security page; if not, find whose certificate it was in the audit log.`,
      },
    };
  }

  private async raise(batch: IncomingAlert[]): Promise<void> {
    if (!batch.length) return;
    const transitions = await this.alerts.record(batch);
    for (const { kind, event } of transitions) {
      void this.routing.deliver(kind, event);
    }
  }

  private async liveClusters(): Promise<Map<string, string>> {
    const rows = await this.clusters.find({
      select: ['id', 'name'],
      where: { status: Not(ClusterStatus.DELETED) },
    });
    return new Map(rows.map((c) => [c.id, c.name]));
  }

  /** Addresses of this installation's own nodes: Flui reaching one node from another. */
  private async ownAddresses(): Promise<Set<string>> {
    const rows = await this.nodes.find({ select: ['ipAddress', 'privateIp'] });
    return new Set(
      rows
        .flatMap((n) => [n.ipAddress, n.privateIp])
        .filter((a): a is string => !!a),
    );
  }
}
