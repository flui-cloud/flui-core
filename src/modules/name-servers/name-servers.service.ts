import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThan, Repository } from 'typeorm';
import {
  NameServersChoice,
  describeNameServers,
  nameServersOf,
  onItsOwnServers,
  recordedNameServers,
  sameChoice,
  wrongChoice,
} from '../infrastructure/clusters/utils/name-servers.core';
import {
  ClusterEntity,
  ClusterStatus,
} from '../infrastructure/clusters/entities/cluster.entity';
import {
  InfrastructureOperationEntity,
  OperationStatus,
  OperationType,
} from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { PrometheusQueryService } from '../observability/services/prometheus-query.service';
import { promString } from '../observability/utils/promql';
import { NameServersChangeService } from './name-servers-change.service';
import {
  ChangeState,
  changeMessage,
  changeProgress,
} from './name-servers-change.core';
import {
  NAME_SERVER_METRIC,
  OWN_NAME_SERVERS_METRIC,
} from './name-servers-ask.scripts';
import {
  NameSample,
  NameServersChange,
  NameServersView,
  ServerNames,
  against,
  foundChoice,
  nameServersView,
  serversNames,
  sinceTheChange,
} from './name-servers-view.core';

const UNDER_WAY = [OperationStatus.PENDING, OperationStatus.IN_PROGRESS];
/** Older than this it is a record nobody closed, not work going on. */
const STILL_AT_IT_MS = 3 * 60 * 60 * 1000;

/** What also touches the servers of a cluster, and would pull the same files or restart them. */
const IN_THE_WAY: Partial<Record<OperationType, string>> = {
  [OperationType.REBUILD_CLUSTER]: 'The cluster is being rebuilt',
  [OperationType.REINSTALL_CLUSTER]: 'The cluster is being installed again',
  [OperationType.STOP_CLUSTER]: 'The cluster is being stopped',
  [OperationType.DELETE_CLUSTER]: 'The cluster is being deleted',
  [OperationType.UPGRADE_K3S]: 'The cluster is being updated',
  [OperationType.NODE_REBOOT_ROUND]: 'Its servers are restarting one by one',
};

@Injectable()
export class NameServersService {
  private readonly logger = new Logger(NameServersService.name);
  private looking = false;

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    private readonly metrics: PrometheusQueryService,
    private readonly changes: NameServersChangeService,
  ) {}

  async view(clusterId: string): Promise<NameServersView> {
    const cluster = await this.cluster(clusterId);
    const servers = await this.reported(cluster);
    const choice =
      recordedNameServers(cluster.metadata) ??
      foundChoice(firstServer(cluster), servers);
    const change = await this.lastChange(cluster);
    const now = new Date();
    return nameServersView({
      choice,
      servers: choice
        ? servers.map((one) =>
            sinceTheChange(against(one, choice), change, now),
          )
        : servers,
      whyNot: await this.whyNot(cluster),
      change,
    });
  }

  /** Starts a change and answers with the view it is followed in. */
  async change(
    clusterId: string,
    wanted: NameServersChoice,
    by: { userId?: string; email?: string } = {},
  ): Promise<NameServersView> {
    const cluster = await this.cluster(clusterId);
    const wrong =
      wrongChoice(wanted, cluster.provider) ??
      onItsOwnServers(wanted, cluster.nodes ?? []);
    if (wrong) throw new BadRequestException(wrong);
    const busy = await this.whyNot(cluster);
    if (busy) throw new ConflictException(busy);

    const servers = await this.reported(cluster);
    const before =
      recordedNameServers(cluster.metadata) ??
      foundChoice(firstServer(cluster), servers) ??
      nameServersOf(cluster.metadata);
    const astray = servers.some(
      (one) => one.reported && !against(one, wanted).follows,
    );
    if (sameChoice(before, wanted) && !astray) {
      throw new BadRequestException(
        'The cluster already uses these name servers. Nothing was changed.',
      );
    }
    await this.changes.start(cluster, before, wanted, by);
    return this.view(clusterId);
  }

  /**
   * Keeps what the servers of a cluster older than the choice say they use, so
   * that the ones added later get the same.
   */
  @Cron('15 */5 * * * *')
  async keepWhatIsFound(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      const clusters = await this.clusters.find({
        where: { status: ClusterStatus.READY },
        relations: ['nodes'],
      });
      for (const cluster of clusters) {
        if (recordedNameServers(cluster.metadata)) continue;
        const found = foundChoice(
          firstServer(cluster),
          await this.reported(cluster),
        );
        if (found) await this.keep(cluster, found);
      }
    } catch (error) {
      this.logger.warn(
        `The name servers in use could not be read: ${(error as Error).message}`,
      );
    } finally {
      this.looking = false;
    }
  }

  private async keep(
    cluster: ClusterEntity,
    found: NameServersChoice,
  ): Promise<void> {
    const now = await this.clusters.findOne({ where: { id: cluster.id } });
    if (!now || recordedNameServers(now.metadata)) return;
    await this.clusters.update(
      { id: cluster.id },
      { metadata: { ...now.metadata, nameServers: found } as never },
    );
    this.logger.log(`${cluster.name}: recorded the name servers it uses`);
  }

  private async cluster(id: string): Promise<ClusterEntity> {
    const cluster = await this.clusters.findOne({
      where: { id },
      relations: ['nodes'],
    });
    if (!cluster) throw new NotFoundException(`Cluster ${id} not found`);
    return cluster;
  }

  private async whyNot(cluster: ClusterEntity): Promise<string | null> {
    if (!cluster.kubeconfigEncrypted) {
      return 'Flui does not hold the access to this cluster, so it cannot change its servers.';
    }
    if (cluster.status !== ClusterStatus.READY) {
      return 'The cluster is not ready. Try again once it is.';
    }
    const going = await this.operations.findOne({
      where: {
        resourceId: cluster.id,
        status: In(UNDER_WAY),
        operationType: In([
          OperationType.CHANGE_NAME_SERVERS,
          ...(Object.keys(IN_THE_WAY) as OperationType[]),
        ]),
        updatedAt: MoreThan(new Date(Date.now() - STILL_AT_IT_MS)),
      },
    });
    if (!going) return null;
    return going.operationType === OperationType.CHANGE_NAME_SERVERS
      ? 'The name servers are already being changed.'
      : `${IN_THE_WAY[going.operationType]}. Try again when that is over.`;
  }

  private async lastChange(
    cluster: ClusterEntity,
  ): Promise<NameServersChange | null> {
    const operation = await this.operations.findOne({
      where: {
        resourceId: cluster.id,
        operationType: OperationType.CHANGE_NAME_SERVERS,
      },
      order: { createdAt: 'DESC' },
    });
    const state = (operation?.metadata as { names?: ChangeState } | undefined)
      ?.names;
    if (!operation || !state) return null;
    return changeView(operation, state);
  }

  private async reported(cluster: ClusterEntity): Promise<ServerNames[]> {
    const [answers, own] = await Promise.all([
      this.samples(cluster, NAME_SERVER_METRIC, 'node, address, position'),
      this.samples(cluster, OWN_NAME_SERVERS_METRIC, 'node'),
    ]);
    return serversNames(
      (cluster.nodes ?? []).map((one) => one.serverName),
      answers,
      own,
    );
  }

  private async samples(
    cluster: ClusterEntity,
    metric: string,
    by: string,
  ): Promise<NameSample[]> {
    const said = await this.metrics
      .queryInstant(
        `max by (${by}) (${metric}{cluster_id="${promString(cluster.id)}"})`,
      )
      .catch(() => null);
    return (said?.data?.result ?? []).map((one) => ({
      node: one.metric?.node,
      address: one.metric?.address,
      position: one.metric?.position,
      value: Number.parseFloat(one.value?.[1] ?? 'NaN'),
    }));
  }
}

const firstServer = (cluster: ClusterEntity): string | undefined =>
  (cluster.nodes ?? []).find((one) => one.nodeType === 'master')?.serverName;

export function changeView(
  operation: InfrastructureOperationEntity,
  state: ChangeState,
): NameServersChange {
  return {
    operationId: operation.id,
    status: operation.status,
    progress: changeProgress(state),
    says: operation.errorMessage ?? changeMessage(state),
    from: describeNameServers(state.before),
    to: describeNameServers(state.wanted),
    by: state.by ?? null,
    startedAt: operation.startedAt?.toISOString?.() ?? null,
    endedAt: operation.completedAt?.toISOString?.() ?? null,
    servers: state.servers,
    notes: state.notes,
  };
}
