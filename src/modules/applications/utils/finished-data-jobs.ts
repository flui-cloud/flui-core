import { DATA_JOB_LABEL } from '../../infrastructure/egress/egress-policy.core';
import type { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';

interface Condition {
  type: string;
  status: string;
  lastTransitionTime?: string | Date;
}

interface DataJob {
  metadata: { name: string };
  spec?: {
    template?: {
      spec?: {
        volumes?: { persistentVolumeClaim?: { claimName: string } }[];
      };
    };
  };
  status?: { conditions?: Condition[] };
}

/**
 * How long the end of a job may stay unread. A copy that has trouble tries for
 * 20 minutes, and one that never looks again must not keep a volume for ever.
 */
const UNREAD_MS = 30 * 60_000;

/**
 * A job that worked on the data of an application holds the volumes it used
 * also once it is over, and they do not go before it does. One that still works
 * is left to end, and one whose end nobody wrote down yet to be read: a copy
 * may be the only place its data is left in. Whether any was left.
 */
export async function dropFinishedDataJobs(
  kubernetes: Pick<
    KubernetesService,
    'listResourcesOrThrow' | 'getResource' | 'deleteResource'
  >,
  kubeconfig: string,
  namespace: string,
  claims: string[],
): Promise<boolean> {
  if (!claims.length) return false;
  const jobs: DataJob[] = await kubernetes.listResourcesOrThrow(
    kubeconfig,
    'Job',
    DATA_JOB_LABEL,
    namespace,
  );
  let isHeld = false;
  for (const job of jobs.filter((j) => holds(j, claims))) {
    const { name } = job.metadata;
    const end = endOf(job);
    // What it reads goes once how it ended is written down.
    const isUnread =
      end &&
      isRecent(end) &&
      !!(await kubernetes.getResource(kubeconfig, 'Secret', name, namespace));
    if (!end || isUnread) isHeld = true;
    else await kubernetes.deleteResource(kubeconfig, 'Job', name, namespace);
  }
  return isHeld;
}

const endOf = ({ status }: DataJob): Condition | undefined =>
  status?.conditions?.find(
    (c) => ['Complete', 'Failed'].includes(c.type) && c.status === 'True',
  );

/** Counted from when Flui started, if it ended before: until then nobody could read it. */
const isRecent = ({ lastTransitionTime }: Condition): boolean =>
  Date.now() - new Date(lastTransitionTime ?? 0).getTime() < UNREAD_MS ||
  process.uptime() * 1000 < UNREAD_MS;

const holds = ({ spec }: DataJob, claims: string[]): boolean =>
  !!spec?.template?.spec?.volumes?.some((v) =>
    claims.includes(v.persistentVolumeClaim?.claimName),
  );
