import * as k8s from '@kubernetes/client-node';
import type { KubernetesService } from '../services/kubernetes.service';
import { FileCache, parseFileCache } from './file-cache.util';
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

/**
 * Null when any of the four answers did not come: half a picture misleads.
 * Files kept in memory are left out where the machine says how many they are.
 */
export async function readMemoryInUse(
  kubernetes: Pick<
    KubernetesService,
    'getKubeClient' | 'makeKubeConfig' | 'parseMemory' | 'nodeContainerFigures'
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
  const caches = await readFileCaches(
    kubernetes,
    kubeconfig,
    nodes.items ?? [],
  );
  const podCache = new Map(
    [...caches.values()].flatMap((cache) => [...cache.podMi]),
  );
  const setAside = new Map(
    (nodes.items ?? []).map((node) => [
      node.metadata?.name ?? '',
      Math.max(
        0,
        mi(node.status?.capacity?.['memory']) -
          mi(node.status?.allocatable?.['memory']),
      ),
    ]),
  );
  return {
    nodes: nodes.items ?? [],
    pods: pods.items ?? [],
    nodeUse: new Map(
      (nodeUse.items ?? []).map((item) => {
        const name = item.metadata?.name ?? '';
        // The kubelet counts these files when it stops apps for lack of memory, so
        // only as many as fit in what the machine sets aside are left out.
        const files = Math.min(
          caches.get(name)?.nodeMi ?? 0,
          setAside.get(name) ?? 0,
        );
        return [name, without(mi(item.usage?.memory), files)];
      }),
    ),
    podUse: new Map(
      (podUse.items ?? []).map((item) => {
        const key = `${item.metadata?.namespace}/${item.metadata?.name}`;
        const used = (item.containers ?? []).reduce(
          (sum, container) => sum + mi(container.usage?.memory),
          0,
        );
        return [key, without(used, podCache.get(key) ?? 0)];
      }),
    ),
  };
}

function without(usedMi: number, filesMi: number): number {
  return Math.max(0, Math.round(usedMi - filesMi));
}

async function readFileCaches(
  kubernetes: Pick<KubernetesService, 'nodeContainerFigures'>,
  kubeconfig: string,
  nodes: k8s.V1Node[],
): Promise<Map<string, FileCache>> {
  const caches = new Map<string, FileCache>();
  await Promise.all(
    nodes.map(async (node) => {
      const name = node.metadata?.name ?? '';
      const text = await withTimeout(
        kubernetes.nodeContainerFigures(kubeconfig, name),
        ASK_TIMEOUT_MS,
      );
      const cache = text ? parseFileCache(text) : null;
      if (cache) caches.set(name, cache);
    }),
  );
  return caches;
}
