import {
  ServerIsolation,
  isIsolated,
  reportedIsolation,
} from './server-isolation.core';

/** One metric sample per node name, as the node status timer and node_exporter publish them. */
export type ServerSamples = Record<string, number>;

export interface NodeMaintenanceRow {
  name: string;
  /** null when the node has not reported since the baseline reached it. */
  securityUpdates: boolean | null;
  rebootRequired: boolean | null;
  /** When the wait for a reboot began. */
  waitingSince: string | null;
  packages: number | null;
  lastBoot: string | null;
  /**
   * `on`: K3s runs with the memory kept for it and the system. `restart`:
   * written, applied when K3s restarts in the window. `off`: not written,
   * because the pods here already reserve more than it would leave them, or
   * Flui has not reached the node yet. null when the node has not reported.
   */
  memoryProtection: 'on' | 'restart' | 'off' | null;
  /**
   * Whether its pods are kept apart over IPv6 as well, as the node finds it:
   * `no_tool` when it cannot be done there, `pods_have_ipv6` when it is not
   * done because the pods use IPv6. null when the node has not reported.
   */
  serverIsolation: ServerIsolation | null;
  /** Marked for a reboot in the current window. */
  marked: boolean;
  schedulable: boolean;
}

export interface NodeMaintenanceView {
  securityUpdates: 'on' | 'off';
  window: unknown;
  nextWindow: string | null;
  serverIsolation: {
    /** `undecided` on a cluster older than the choice: nothing was changed there. */
    choice: 'on' | 'off' | 'undecided';
    /** Every node of the cluster reports it, whatever was chosen. */
    confirmed: boolean;
  };
  nodes: NodeMaintenanceRow[];
}

export function clusterIsolation(
  choice: boolean | undefined,
  nodes: string[],
  samples: ServerSamples,
): NodeMaintenanceView['serverIsolation'] {
  const decided = choice ? 'on' : 'off';
  return {
    choice: choice === undefined ? 'undecided' : decided,
    confirmed: isIsolated(nodes, samples),
  };
}

const at = (seconds: number | undefined): string | null =>
  seconds && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;

/**
 * Joins what each node reports with what Kubernetes says of it, both by node
 * name. A node that reports nothing yet shows as unknown, never as
 * patched.
 */
export function nodeMaintenanceRows(
  nodes: Array<{ id: string; serverName: string }>,
  metrics: {
    updates: ServerSamples;
    reboot: ServerSamples;
    since: ServerSamples;
    packages: ServerSamples;
    boot: ServerSamples;
    memory?: ServerSamples;
    k3sRestart?: ServerSamples;
    isolation?: ServerSamples;
  },
  kube: Record<string, { marked: boolean; schedulable: boolean }>,
): NodeMaintenanceRow[] {
  return nodes
    .map((n) => {
      const key = n.serverName;
      const has = (s: ServerSamples) => key in s;
      const reboot = has(metrics.reboot) ? metrics.reboot[key] === 1 : null;
      return {
        name: n.serverName,
        securityUpdates: has(metrics.updates)
          ? metrics.updates[key] === 1
          : null,
        rebootRequired: reboot,
        waitingSince: reboot ? at(metrics.since[key]) : null,
        packages: reboot ? (metrics.packages[key] ?? null) : null,
        lastBoot: at(metrics.boot[key]),
        memoryProtection: memoryProtectionOf(
          metrics.memory?.[key],
          metrics.k3sRestart?.[key],
        ),
        serverIsolation: reportedIsolation(metrics.isolation?.[key]),
        marked: kube[n.serverName]?.marked ?? false,
        schedulable: kube[n.serverName]?.schedulable ?? true,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function memoryProtectionOf(
  written: number | undefined,
  restart: number | undefined,
): NodeMaintenanceRow['memoryProtection'] {
  if (written === undefined) return null;
  if (written !== 1) return 'off';
  return restart === 1 ? 'restart' : 'on';
}
