import * as k8s from '@kubernetes/client-node';
import type { KubernetesService } from '../services/kubernetes.service';
import { withTimeout } from './with-timeout.util';

const ASK_TIMEOUT_MS = 6_000;

export interface MemoryInUse {
  nodes: k8s.V1Node[];
  /** Running pods only. */
  pods: k8s.V1Pod[];
  /** Mi in use, by machine name. */
  nodeUse: Map<string, number>;
  /** Mi in use, by `namespace/name`. */
  podUse: Map<string, number>;
}

export function podKey(pod: k8s.V1Pod): string {
  return `${pod.metadata?.namespace}/${pod.metadata?.name}`;
}

/** Null when any of the four answers did not come: half a picture misleads. */
export async function readMemoryInUse(
  kubernetes: Pick<
    KubernetesService,
    'getKubeClient' | 'makeKubeConfig' | 'parseMemory'
  >,
  kubeconfig: string,
): Promise<MemoryInUse | null> {
  const { coreApi } = kubernetes.getKubeClient(kubeconfig);
  const metrics = new k8s.Metrics(kubernetes.makeKubeConfig(kubeconfig));
  const [nodes, pods, nodeUse, podUse] = await Promise.all([
    withTimeout(coreApi.listNode(), ASK_TIMEOUT_MS),
    withTimeout(
      coreApi.listPodForAllNamespaces({
        fieldSelector: 'status.phase=Running',
      }),
      ASK_TIMEOUT_MS,
    ),
    withTimeout(metrics.getNodeMetrics(), ASK_TIMEOUT_MS),
    withTimeout(metrics.getPodMetrics(), ASK_TIMEOUT_MS),
  ]);
  if (!nodes || !pods || !nodeUse || !podUse) return null;
  const mi = (text: string | undefined) => kubernetes.parseMemory(text ?? '0');
  return {
    nodes: nodes.items ?? [],
    pods: pods.items ?? [],
    nodeUse: new Map(
      (nodeUse.items ?? []).map((item) => [
        item.metadata?.name ?? '',
        mi(item.usage?.memory),
      ]),
    ),
    podUse: new Map(
      (podUse.items ?? []).map((item) => [
        `${item.metadata?.namespace}/${item.metadata?.name}`,
        (item.containers ?? []).reduce(
          (sum, container) => sum + mi(container.usage?.memory),
          0,
        ),
      ]),
    ),
  };
}
