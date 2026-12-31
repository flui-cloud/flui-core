import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ClusterNodeEntity } from '../../infrastructure/clusters/entities/cluster-node.entity';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { liveControlWhere } from '../../infrastructure/clusters/utils/live-control-cluster.util';
import { controlSeenAt } from '../../infrastructure/networking/control-seen-at';
import { AlertEventEntity } from '../../observability/entities/alert-event.entity';
import { WITHOUT_CERTIFICATE_ALERT } from '../../security/node-access/node-access.core';

const PREPARING_MS = 30 * 60_000;

type Raised = Pick<
  AlertEventEntity,
  'alertname' | 'clusterId' | 'labels' | 'startsAt'
>;

/** Alerts about what Flui itself is doing, which are no news to anybody. */
@Injectable()
export class ExpectedAlertsService {
  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
  ) {}

  async unexpected<T extends { event: Raised }>(raised: T[]): Promise<T[]> {
    const ids = [...new Set(raised.map(({ event }) => event.clusterId))].filter(
      (id): id is string => Boolean(id),
    );
    if (ids.length === 0) return raised;
    const found = await this.clusters.find({
      select: { id: true, status: true, metadata: true },
      where: { id: In(ids) },
    });
    const byId = new Map(found.map((cluster) => [cluster.id, cluster]));
    const kept: T[] = [];
    for (const one of raised) {
      const cluster = byId.get(one.event.clusterId ?? '');
      if (cluster && (await this.expected(one.event, cluster))) continue;
      kept.push(one);
    }
    return kept;
  }

  /** Whoever deletes a cluster knows that what runs on it stops. */
  private async expected(
    event: Raised,
    cluster: ClusterEntity,
  ): Promise<boolean> {
    return (
      cluster.status === ClusterStatus.DELETING ||
      cluster.status === ClusterStatus.DELETED ||
      (event.alertname === WITHOUT_CERTIFICATE_ALERT &&
        (await this.fluiPreparing(event, cluster)))
    );
  }

  /**
   * Some providers take no first script, so Flui signs in to a new server with
   * a key to run it: the server trusts no certificate of Flui's before that.
   */
  private async fluiPreparing(
    event: Raised,
    cluster: ClusterEntity,
  ): Promise<boolean> {
    const { hostname, source_ip: source } = event.labels ?? {};
    if (!hostname || !source) return false;
    const server = await this.nodes.findOne({
      where: { clusterId: cluster.id, serverName: hostname },
    });
    const age = event.startsAt.getTime() - (server?.createdAt.getTime() ?? 0);
    if (!server || age > PREPARING_MS) return false;
    if (source === controlSeenAt(cluster)) return true;
    const own = await this.nodes.find({
      where: { cluster: liveControlWhere() },
    });
    return own.some((node) =>
      [node.ipAddress, node.privateIp].includes(source),
    );
  }
}
