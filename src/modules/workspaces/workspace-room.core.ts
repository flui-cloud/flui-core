import type * as k8s from '@kubernetes/client-node';
import { parseStorageQuantityToBytes } from '../../common/utils/storage-quantity.util';
import { memoryRecipe } from '../node-maintenance/memory-protection.core';
import {
  RESERVED_CPU,
  WORKSPACE_SIZES,
  WorkspaceSize,
} from './workspace-manifests';

const MI = 1024 * 1024;
const miOf = (quantity?: string) =>
  Math.floor(parseStorageQuantityToBytes(quantity) / MI);

export interface ServerRoom {
  name: string;
  /** All the memory of the server, in MiB. */
  totalMi: number;
  /** What pods may use together, and what they already reserve. */
  allocatable: { memory: number; cpu: number };
  requested: { memory: number; cpu: number };
  /** Free by the server's own count, the one it gives up pods by; null when it does not say. */
  freeMi: number | null;
  /** It has just run short, and takes nothing new for some minutes. */
  short: boolean;
  /** All that the other Workspaces on it may use, and the part they do not use yet. */
  promisedMi: number;
  growthMi: number;
}

export type Room =
  | { fits: true; servers: string[] }
  | { fits: false; reason: 'too_big' | 'not_now' };

/**
 * A Workspace reserves next to nothing and may use much more. A server takes
 * one only when it could use all it is allowed and still leave the server above
 * the point where it starts to give up pods, applications among them.
 */
export function roomFor(size: WorkspaceSize, servers: ServerRoom[]): Room {
  const { memoryMi } = WORKSPACE_SIZES[size];
  const bigEnough = servers.filter((s) => s.allocatable.memory >= memoryMi);
  if (!bigEnough.length && servers.length) {
    return { fits: false, reason: 'too_big' };
  }
  const fitting = bigEnough.filter((s) => {
    const most = memoryMi + s.promisedMi;
    const keep = memoryRecipe('server', s.totalMi).evictionSoftMi;
    const enoughFree =
      s.freeMi === null
        ? s.allocatable.memory - s.requested.memory >= most
        : s.freeMi >= memoryMi + s.growthMi + keep;
    return (
      !s.short &&
      s.allocatable.cpu - s.requested.cpu >= RESERVED_CPU &&
      s.allocatable.memory >= most &&
      enoughFree
    );
  });
  return fitting.length
    ? { fits: true, servers: fitting.map((s) => s.name) }
    : { fits: false, reason: 'not_now' };
}

export const isShort = (node: k8s.V1Node) =>
  !!node.status?.conditions?.some(
    (c) => c.type === 'MemoryPressure' && c.status === 'True',
  );

export const totalMemoryMi = (node: k8s.V1Node) =>
  miOf(node.status?.capacity?.memory);

/** Neither cordoned nor kept for something else: a Workspace tolerates nothing. */
export const takesNew = ({ spec }: k8s.V1Node) =>
  !spec?.unschedulable &&
  !spec?.taints?.some(
    (t) => t.effect === 'NoSchedule' || t.effect === 'NoExecute',
  );

/** What another Workspace may use, wherever it stands in its start. */
export interface Neighbour {
  namespace: string;
  /** Null when it is not placed yet: it may land on any server. */
  server: string | null;
  limitMi: number;
}

/**
 * The other Workspaces that are on. One whose machine was just asked for has no
 * pod yet, and counts all the same: two started together must see each other.
 */
export function neighbours(
  pods: k8s.V1Pod[],
  machines: k8s.V1Deployment[],
  except: string,
): Neighbour[] {
  const limitOf = (spec?: k8s.V1PodSpec) =>
    (spec?.containers ?? []).reduce(
      (sum, c) => sum + miOf(c.resources?.limits?.memory),
      0,
    );
  const placed = pods
    .filter(
      ({ status }) =>
        status?.phase !== 'Succeeded' && status?.phase !== 'Failed',
    )
    .map((pod) => ({
      namespace: pod.metadata?.namespace ?? '',
      server: pod.spec?.nodeName ?? null,
      limitMi: limitOf(pod.spec),
    }));
  const seen = new Set(placed.map((p) => p.namespace));
  const asked = machines
    .filter(
      ({ metadata, spec }) =>
        !!spec?.replicas && !seen.has(metadata?.namespace ?? ''),
    )
    .map(({ metadata, spec }) => ({
      namespace: metadata?.namespace ?? '',
      server: null,
      limitMi: limitOf(spec?.template.spec),
    }));
  return [...placed, ...asked].filter((n) => n.namespace !== except);
}

/** `useMi` is what each namespace uses now, already missing from what is free. */
export function promisedOn(
  server: string,
  others: Neighbour[],
  useMi: Map<string, number>,
): Pick<ServerRoom, 'promisedMi' | 'growthMi'> {
  const here = others.filter((n) => !n.server || n.server === server);
  const sum = (of: (n: Neighbour) => number) =>
    here.reduce((total, n) => total + of(n), 0);
  return {
    promisedMi: sum((n) => n.limitMi),
    growthMi: sum((n) =>
      Math.max(0, n.limitMi - (useMi.get(n.namespace) ?? 0)),
    ),
  };
}
