import type { V1ContainerStatus, V1Pod } from '@kubernetes/client-node';

const statusesOf = (pod: V1Pod): V1ContainerStatus[] => [
  ...(pod.status?.initContainerStatuses ?? []),
  ...(pod.status?.containerStatuses ?? []),
];

/** The container at work before the database answers, or null when none is. */
export function containerAtWork(pod: V1Pod): string | null {
  if (pod.metadata?.deletionTimestamp) return null;
  return (
    statusesOf(pod).find((s) => s.state?.running && !s.ready)?.name ?? null
  );
}

/** Of what lays the data down and of the database, not of what runs beside it. */
export function timesRestarted(pod: V1Pod, database: string): number {
  const counted = [
    ...(pod.status?.initContainerStatuses ?? []),
    ...(pod.status?.containerStatuses ?? []).filter((s) => s.name === database),
  ];
  return Math.max(0, ...counted.map((s) => s.restartCount ?? 0));
}

/**
 * A database made from a backup lays down its data before it answers, which
 * takes as long as the data is large. One that starts over is not at work.
 */
export function stillRestoring(pods: V1Pod[], database: string): boolean {
  return pods.some(
    (pod) => containerAtWork(pod) && !timesRestarted(pod, database),
  );
}
