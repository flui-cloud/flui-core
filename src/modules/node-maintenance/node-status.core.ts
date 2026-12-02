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
  /** Marked for a reboot in the current window. */
  marked: boolean;
  schedulable: boolean;
}

export interface NodeMaintenanceView {
  securityUpdates: 'on' | 'off';
  window: unknown;
  nextWindow: string | null;
  nodes: NodeMaintenanceRow[];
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
        marked: kube[n.serverName]?.marked ?? false,
        schedulable: kube[n.serverName]?.schedulable ?? true,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
