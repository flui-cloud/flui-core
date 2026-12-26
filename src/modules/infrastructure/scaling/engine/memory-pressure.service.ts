import { Injectable, Logger } from '@nestjs/common';
import type * as k8s from '@kubernetes/client-node';
import { SharedNumbersService } from '../../../../common/shared-numbers/shared-numbers.service';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { ClusterEntity } from '../../clusters/entities/cluster.entity';
import { ClusterNodeEntity } from '../../clusters/entities/cluster-node.entity';
import { appOfPod } from '../../clusters/services/unschedulable-pods.service';
import { KubernetesService } from '../../shared/services/kubernetes.service';
import {
  MemoryInUse,
  podKey,
  readMemoryInUse,
} from '../../shared/utils/memory-in-use.util';
import { withTimeout } from '../../shared/utils/with-timeout.util';
import {
  MemoryAfter,
  MemoryReading,
  MovableApp,
  NodeMemory,
  PRESSURE_READINGS,
  SETTLED_MINUTES,
  appsToMove,
  memoryAfterRemoval,
  memoryState,
  percentUsed,
} from './memory-pressure.core';
import { takesWork } from './room.core';

const ASK_TIMEOUT_MS = 6_000;
const APP_ID_LABEL = 'flui-app-id';
const HOSTNAME = 'kubernetes.io/hostname';
/** Soft on purpose: work tied to this machine still starts on it. */
export const PRESSURE_TAINT = 'flui.cloud/memory-pressure';

export interface MemoryOfFleet extends MemoryReading {
  /** What could start again on another machine, from the fullest one. */
  toMove: MovableApp[];
}

@Injectable()
export class MemoryPressureService {
  private readonly logger = new Logger(MemoryPressureService.name);

  constructor(
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
    private readonly numbers: SharedNumbersService,
  ) {}

  /**
   * Null when the cluster did not say how much memory it uses, which decides
   * nothing. `observe` counts this reading; a person looking at a page must not
   * make a fleet look full for longer than it has been.
   */
  async read(
    groupId: string,
    cluster: ClusterEntity,
    threshold: number,
    observe: boolean,
  ): Promise<MemoryOfFleet | null> {
    const seen = await this.snapshot(cluster);
    if (!seen) return null;
    const nodes = memoryOf(seen, (node) => takesWork(node), this.kubernetes);
    if (!nodes.length) return null;

    const key = `scaling:memory:${groupId}`;
    const emptiest = Math.min(...nodes.map(percentUsed));
    if (observe) await this.numbers.sample(key, emptiest, PRESSURE_READINGS);
    const reading = memoryState(
      nodes,
      threshold,
      await this.numbers.samples(key),
    );
    if (!reading) return null;
    const toMove =
      reading.state === 'uneven'
        ? appsToMove(
            movableFrom(seen, reading.fullest.name, new Date()),
            reading.emptiest,
            threshold,
          )
        : [];
    return { ...reading, toMove };
  }

  /** Null when the cluster did not say, and never a yes. */
  async withoutNode(
    cluster: ClusterEntity,
    node: ClusterNodeEntity,
    threshold: number,
  ): Promise<MemoryAfter | null> {
    const seen = await this.snapshot(cluster);
    if (!seen) return null;
    const staying = memoryOf(
      seen,
      (item) => item.metadata?.name !== node.serverName && takesWork(item),
      this.kubernetes,
    );
    const moving = seen.pods
      .filter((pod) => pod.spec?.nodeName === node.serverName && !stays(pod))
      .map((pod) => seen.podUse.get(podKey(pod)) ?? 0);
    return memoryAfterRemoval(staying, moving, threshold);
  }

  /**
   * Starts the chosen apps again with the full machine marked as the last
   * choice, so they land on the one with room.
   */
  async relieve(
    cluster: ClusterEntity,
    fullest: string,
    apps: MovableApp[],
  ): Promise<string[]> {
    const kubeconfig = this.kubeconfigOf(cluster);
    if (!kubeconfig || !apps.length) return [];
    await this.mark(kubeconfig, fullest);
    const moved: string[] = [];
    for (const app of apps) {
      try {
        await this.kubernetes.restartWorkload(
          kubeconfig,
          'Deployment',
          app.namespace,
          app.workload,
        );
        moved.push(app.app);
      } catch (err) {
        this.logger.warn(
          `Could not move ${app.namespace}/${app.workload} off ${fullest}: ${(err as Error).message}`,
        );
      }
    }
    return moved;
  }

  /** Takes the mark off every machine, once none is full any more. */
  async settle(cluster: ClusterEntity): Promise<void> {
    const kubeconfig = this.kubeconfigOf(cluster);
    if (!kubeconfig) return;
    const { coreApi } = this.kubernetes.getKubeClient(kubeconfig);
    const nodes = await withTimeout(coreApi.listNode(), ASK_TIMEOUT_MS);
    for (const node of nodes?.items ?? []) {
      const taints = node.spec?.taints ?? [];
      if (!taints.some((taint) => taint.key === PRESSURE_TAINT)) continue;
      await this.writeTaints(
        kubeconfig,
        node,
        taints.filter((taint) => taint.key !== PRESSURE_TAINT),
      );
    }
  }

  private async mark(kubeconfig: string, name: string): Promise<void> {
    const { coreApi } = this.kubernetes.getKubeClient(kubeconfig);
    const node = await coreApi.readNode({ name });
    const taints = node.spec?.taints ?? [];
    if (taints.some((taint) => taint.key === PRESSURE_TAINT)) return;
    await this.writeTaints(kubeconfig, node, [
      ...taints,
      { key: PRESSURE_TAINT, effect: 'PreferNoSchedule' },
    ]);
  }

  /**
   * The list is replaced whole, so the version read goes with it: a taint the
   * cluster added in between makes this write fail instead of being lost.
   */
  private async writeTaints(
    kubeconfig: string,
    node: k8s.V1Node,
    taints: k8s.V1Taint[],
  ): Promise<void> {
    await this.kubernetes.mergePatchObject(kubeconfig, {
      apiVersion: 'v1',
      kind: 'Node',
      metadata: {
        name: node.metadata?.name,
        resourceVersion: node.metadata?.resourceVersion,
      },
      spec: { taints },
    } as never);
  }

  private kubeconfigOf(cluster: ClusterEntity): string | null {
    return cluster.kubeconfigEncrypted
      ? this.encryption.decrypt(cluster.kubeconfigEncrypted)
      : null;
  }

  private async snapshot(cluster: ClusterEntity): Promise<MemoryInUse | null> {
    const kubeconfig = this.kubeconfigOf(cluster);
    if (!kubeconfig) return null;
    try {
      return await readMemoryInUse(this.kubernetes, kubeconfig);
    } catch (err) {
      this.logger.warn(
        `Memory in use unavailable for ${cluster.name}: ${(err as Error).message}`,
      );
      return null;
    }
  }
}

/** Only machines whose use was read: an unread one is not an empty one. */
function memoryOf(
  seen: MemoryInUse,
  wanted: (node: k8s.V1Node) => boolean,
  parse: Pick<KubernetesService, 'parseMemory'>,
): NodeMemory[] {
  return seen.nodes.filter(wanted).flatMap((node) => {
    const name = node.metadata?.name ?? '';
    const usedMi = seen.nodeUse.get(name);
    if (usedMi === undefined) return [];
    return [
      {
        name,
        usedMi,
        allocatableMi: parse.parseMemory(
          node.status?.allocatable?.['memory'] ?? '0',
        ),
      },
    ];
  });
}

function stays(pod: k8s.V1Pod): boolean {
  return (
    pod.metadata?.ownerReferences?.[0]?.kind === 'DaemonSet' ||
    Boolean(pod.metadata?.annotations?.['kubernetes.io/config.mirror'])
  );
}

/** Nothing of the pod is on its machine: no disk, no folder of the host, no tie to it by name. */
function keepsNothingHere(pod: k8s.V1Pod): boolean {
  return (
    !pod.spec?.nodeSelector?.[HOSTNAME] &&
    !(pod.spec?.volumes ?? []).some(
      (volume) => volume.persistentVolumeClaim || volume.hostPath,
    )
  );
}

function settled(pod: k8s.V1Pod, now: Date): boolean {
  const started = pod.status?.startTime;
  if (!started) return false;
  const minutes = (now.getTime() - new Date(started).getTime()) / 60_000;
  return minutes >= SETTLED_MINUTES;
}

/** The deployment behind an app a person deployed; null for any other pod. */
function deploymentOf(pod: k8s.V1Pod): string | null {
  const labels = pod.metadata?.labels ?? {};
  const owner = pod.metadata?.ownerReferences?.[0];
  if (!labels[APP_ID_LABEL] || owner?.kind !== 'ReplicaSet') return null;
  const hash = labels['pod-template-hash'];
  return hash && owner.name.endsWith(`-${hash}`)
    ? owner.name.slice(0, -hash.length - 1)
    : null;
}

function movableFrom(
  seen: MemoryInUse,
  nodeName: string,
  now: Date,
): MovableApp[] {
  const byWorkload = new Map<string, MovableApp>();
  for (const pod of seen.pods) {
    if (pod.spec?.nodeName !== nodeName) continue;
    const workload = deploymentOf(pod);
    if (!workload || !keepsNothingHere(pod) || !settled(pod, now)) continue;
    const namespace = pod.metadata?.namespace ?? '';
    const key = `${namespace}/${workload}`;
    const app = byWorkload.get(key) ?? {
      namespace,
      workload,
      app: appOfPod(pod),
      usedMi: 0,
    };
    app.usedMi += seen.podUse.get(podKey(pod)) ?? 0;
    byWorkload.set(key, app);
  }
  return [...byWorkload.values()];
}
