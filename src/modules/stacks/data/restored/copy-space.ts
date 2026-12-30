import {
  COPY_SPACE_LABEL,
  DATA_JOB_LABEL,
} from '../../../infrastructure/egress/egress-policy.core';
import type { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import { buildCopySpaceFence } from '../../core/instance-space.manifest';
import { assertSpaceOf } from '../real/copy-traces';
import { jobName } from '../step-job.core';
import type { ArchiveWay } from './archive-way.service';

/** Of its own, so that whatever is in it goes with it, and closed before anything is in it. */
export async function makeCopySpace(
  k8s: KubernetesService,
  kubeconfig: string,
  space: {
    namespace: string;
    run: string;
    /** The one database it may reach. */
    to: { namespace: string; podLabels: Record<string, string>; port: number };
    way: ArchiveWay;
    /** What the database downloads its image with, taken along. */
    pullsWith: Array<{ name: string }>;
    /** What its containers may do. */
    pods?: 'baseline' | 'restricted';
  },
): Promise<void> {
  const { namespace, run, to, way, pullsWith, pods = 'baseline' } = space;
  await k8s.ensureNamespaceExists(kubeconfig, namespace, {
    [COPY_SPACE_LABEL]: run,
    'pod-security.kubernetes.io/enforce': pods,
  });
  await assertSpaceOf(k8s, kubeconfig, namespace, run);
  await k8s.applyManifest(kubeconfig, buildCopySpaceFence(namespace, to, way));
  for (const { name } of pullsWith) {
    const access = await k8s.getResource(
      kubeconfig,
      'Secret',
      name,
      to.namespace,
    );
    if (!access) continue;
    const { type, data } = access;
    await k8s.applyManifest(
      kubeconfig,
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name, namespace, labels: { [DATA_JOB_LABEL]: run } },
        type,
        data,
      }),
    );
  }
}

/** What a job reads belongs to it, so that it goes with it also when nobody is left to take it away. */
export async function giveToJob(
  k8s: KubernetesService,
  kubeconfig: string,
  {
    run,
    namespace,
    secret,
  }: { run: string; namespace: string; secret: Record<string, unknown> },
): Promise<void> {
  const name = jobName({ id: run, kind: 'copy' });
  const job = await k8s.getResource(kubeconfig, 'Job', name, namespace);
  const uid = job?.metadata?.uid;
  if (!uid) return;
  await k8s.applyManifest(
    kubeconfig,
    JSON.stringify({
      ...secret,
      metadata: {
        ...(secret.metadata as object),
        ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name, uid }],
      },
    }),
  );
}
