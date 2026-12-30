import {
  COPY_SPACE_LABEL,
  DATA_JOB_LABEL,
} from '../../../infrastructure/egress/egress-policy.core';
import type { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import { copyWayInName, isCopySpace } from '../../core/instance-space.manifest';
import { CannotGoOnError } from '../../executor/executor-errors';
import { jobName } from '../step-job.core';

/** Where a copy, or a backup on its way in, runs; and the instance it was let into. */
export interface CopyPlace {
  id: string;
  from: string;
  to: string;
}

/** Whether that space was made for this load, and what is in it may be written and thrown away. */
const isSpaceOf = (
  space: { metadata: { labels?: Record<string, string> } },
  run: string,
): boolean => space.metadata.labels?.[COPY_SPACE_LABEL] === run;

/** Asked before anything is written there: its name alone does not make it one of Flui's. */
export async function assertSpaceOf(
  k8s: KubernetesService,
  kubeconfig: string,
  name: string,
  run: string,
): Promise<void> {
  const space = await k8s.getResource(kubeconfig, 'Namespace', name);
  // One that went meanwhile refuses the write by itself, and is made again.
  if (!space || isSpaceOf(space, run)) return;
  throw new CannotGoOnError(
    `The place this backup was to be loaded from, ${name}, is used by something else on the cluster of the copy. Nothing was written in it. Ask for the data again.`,
  );
}

/** Takes a copy away, over or not, with what it was given. True once its last pod is gone. */
export async function removeCopy(
  k8s: KubernetesService,
  kubeconfig: string,
  { id, from, to }: CopyPlace,
): Promise<boolean> {
  const closeWayIn = () =>
    k8s.deleteResource(kubeconfig, 'NetworkPolicy', copyWayInName(id), to);
  const own = `${DATA_JOB_LABEL}=${id}`;
  const name = jobName({ id, kind: 'copy' });
  if (isCopySpace(from)) {
    await closeWayIn();
    const space = await k8s.getResource(kubeconfig, 'Namespace', from);
    if (!space) return true;
    if (isSpaceOf(space, id)) {
      if (!space.metadata.deletionTimestamp) {
        await k8s.deleteNamespace(kubeconfig, from);
      }
      return !(await k8s.getResource(kubeconfig, 'Namespace', from));
    }
    // Somebody else's by now: only what this load put there goes, and nothing waits for the rest.
    const access = await k8s.listResourcesOrThrow(
      kubeconfig,
      'Secret',
      own,
      from,
    );
    for (const { metadata } of access) {
      await k8s.deleteResource(kubeconfig, 'Secret', metadata.name, from);
    }
  }
  for (const kind of ['Job', 'Secret']) {
    await k8s.deleteResource(kubeconfig, kind, name, from);
  }
  await closeWayIn();
  const pods = await k8s.listPodsByLabel(kubeconfig, from, own);
  return pods.length === 0;
}
