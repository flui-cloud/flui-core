import { Injectable, Logger } from '@nestjs/common';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { PrometheusQueryService } from '../observability/services/prometheus-query.service';
import { promString } from '../observability/utils/promql';
import {
  ISOLATION_METRIC,
  type IsolationAnswer,
  isolationOf,
} from './server-isolation.core';

/** Whether the servers of a cluster keep their pods apart over IPv6 too, by their own account. */
@Injectable()
export class ServerIsolationService {
  private readonly logger = new Logger(ServerIsolationService.name);

  constructor(
    private readonly kube: KubernetesService,
    private readonly metrics: PrometheusQueryService,
  ) {}

  /** False too when nobody can tell: a server that does not report counts as open. */
  async confirmedOn(clusterId: string, kubeconfig: string): Promise<boolean> {
    return (await this.answerOf(clusterId, kubeconfig)) === 'on';
  }

  async answerOf(
    clusterId: string,
    kubeconfig: string,
  ): Promise<IsolationAnswer> {
    try {
      const [nodes, result] = await Promise.all([
        this.kube.listNodes(kubeconfig),
        this.metrics.queryInstant(
          `min by (node) (${ISOLATION_METRIC}{cluster_id="${promString(clusterId)}"} == bool 1)`,
        ),
      ]);
      const samples: Record<string, number> = {};
      for (const { metric, value } of result.data?.result ?? []) {
        if (metric?.node) samples[metric.node] = Number(value?.[1]);
      }
      return isolationOf(
        nodes.map((n) => n.metadata?.name ?? ''),
        samples,
      );
    } catch (error) {
      this.logger.warn(
        `Whether the servers of cluster ${clusterId} are isolated could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 'unknown';
    }
  }
}
