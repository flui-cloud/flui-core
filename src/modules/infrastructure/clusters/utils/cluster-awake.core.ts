import type { V1Node, V1Pod } from '@kubernetes/client-node';

export const AWAKE_WITHIN_MS = 6 * 60_000;
export const LOOK_AGAIN_MS = 5_000;
/** A server still starting can swallow a request, which then hangs for minutes. */
export const ANSWER_WITHIN_MS = 8_000;
/** The clocks of the servers and of Flui may differ by this much. */
const CLOCKS_APART_MS = 10_000;

/**
 * The servers that have not reported since they were started. Until a server
 * reports again, the cluster repeats what it said before it was turned off.
 */
export function stillAsleep(
  nodes: V1Node[],
  startedAt: Map<string, number>,
): string[] {
  const reported = new Map(nodes.map((n) => [n.metadata?.name, readySince(n)]));
  return [...startedAt]
    .filter(([name, since]) => {
      const seen = reported.get(name);
      return seen === undefined || seen < since - CLOCKS_APART_MS;
    })
    .map(([name]) => name);
}

function readySince(node: V1Node): number | undefined {
  const ready = node.status?.conditions?.find((c) => c.type === 'Ready');
  if (ready?.status !== 'True' || !ready.lastHeartbeatTime) return undefined;
  return new Date(ready.lastHeartbeatTime).getTime();
}

/**
 * A copy that was closed with its server and has another in its place. The
 * cluster keeps the record, and an app would show one more at every stop.
 */
export function closedWithItsServer(pod: V1Pod): boolean {
  const { phase, reason, conditions } = pod.status ?? {};
  return (
    (phase === 'Succeeded' || phase === 'Failed') &&
    reason !== 'Evicted' &&
    !!pod.metadata?.ownerReferences?.some((o) => o.kind === 'ReplicaSet') &&
    !!conditions?.some(
      (c) =>
        c.type === 'DisruptionTarget' && c.reason === 'TerminationByKubelet',
    )
  );
}

export function asleepMessage(names: string[], total: number): string {
  if (names.length === total) {
    return 'The servers are on, but the cluster does not answer yet. Look at it again in a few minutes; if it still does not answer, stop it and start it again.';
  }
  const which = names.join(', ');
  return names.length === 1
    ? `The cluster is on, but ${which} has not come back. Apps on it stay stopped until it does.`
    : `The cluster is on, but ${which} have not come back. Apps on them stay stopped until they do.`;
}
