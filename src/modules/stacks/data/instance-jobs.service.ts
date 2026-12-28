import { Injectable } from '@nestjs/common';
import { DATA_JOB_LABEL } from '../../infrastructure/egress/egress-policy.core';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import {
  imageNotArriving,
  willNotArrive,
} from '../../infrastructure/shared/utils/image-download.util';
import { whyHalfStopped } from '../../backups/services/logical-dump-load.util';
import type { DataRun } from './instance-data.core';
import {
  JobStatus,
  MOST_BYTES,
  NOT_ACCEPTED,
  NO_SERVER,
  StepEnd,
  StepJob,
  StepPod,
  isNotAccepted,
  jobName,
  neverHadPod,
  neverStarted,
  noImage,
  stepObjects,
  tellable,
  waitedTooLong,
  whyFailed,
} from './step-job.core';

const LINES = 200;
/** Of one that is over and said on its way what it did, however much its tools said after that. */
const ALL_LINES = 5000;

/** `raw` is the output with everything in it: read for what a script of Flui says, and never kept. */
interface Output {
  log: string;
  raw: string;
}

export type JobState =
  | ({ is: 'going' } & Output)
  | ({ is: 'done' } & Output)
  | ({ is: 'failed' } & Output & StepEnd)
  | { is: 'missing' };

/**
 * The one place that starts and follows the jobs that work on the data of an
 * instance: its steps, its dumps, and what is put back. A job is named after
 * its run and stays until the instance goes, so asking twice is one job.
 */
@Injectable()
export class InstanceJobsService {
  constructor(private readonly k8s: KubernetesService) {}

  tooBig({ files }: Pick<StepJob, 'files'>): boolean {
    const bytes = Object.values(files).reduce(
      (sum, content) => sum + Buffer.byteLength(content),
      0,
    );
    return bytes > MOST_BYTES;
  }

  /**
   * What the job reads may be secrets of the original, so it belongs to the job
   * and goes with it, also when nobody is left to take it away. The job is there
   * first and waits for it. A worker that was overtaken writes none.
   */
  async start(
    kubeconfig: string,
    wanted: StepJob,
    assertCurrent: () => Promise<void>,
  ): Promise<void> {
    const { files, job } = stepObjects(wanted);
    const name = jobName(wanted.run);
    await assertCurrent();
    await this.once(() => this.k8s.createObject(kubeconfig, job));
    const made = await this.k8s.getResource(
      kubeconfig,
      'Job',
      name,
      wanted.namespace,
    );
    await assertCurrent();
    const uid = made?.metadata?.uid;
    if (!uid) return;
    const metadata = {
      ...(files.metadata as object),
      ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name, uid }],
    };
    await this.k8s.applyManifest(
      kubeconfig,
      JSON.stringify({ ...files, metadata }),
    );
  }

  /** Whether one that goes on has what it reads. Flui may have stopped between the two. */
  async hasFiles(
    kubeconfig: string,
    namespace: string,
    run: Pick<DataRun, 'id' | 'kind'>,
  ): Promise<boolean> {
    return !!(await this.k8s.getResource(
      kubeconfig,
      'Secret',
      jobName(run),
      namespace,
    ));
  }

  async stateOf(
    kubeconfig: string,
    namespace: string,
    run: Pick<DataRun, 'id' | 'kind'>,
    secrets: string[],
    /** For one whose output says what it did: it is not over until that is read. */
    { mustAnswer = false } = {},
  ): Promise<JobState> {
    const name = jobName(run);
    const job = await this.k8s.getResource(kubeconfig, 'Job', name, namespace);
    if (!job) return { is: 'missing' };
    const pods = (await this.k8s.listPodsByLabel(
      kubeconfig,
      namespace,
      `${DATA_JOB_LABEL}=${run.id}`,
    )) as StepPod[];
    const [pod] = pods;
    const status: JobStatus = job.status ?? {};
    const ended = (type: string) =>
      (status.conditions ?? []).some(
        (c) => c.type === type && c.status === 'True',
      );
    const isOver = ended('Complete') || ended('Failed');
    const raw = await this.logOf(
      kubeconfig,
      namespace,
      pod,
      mustAnswer && isOver,
    );
    const said = { raw, log: tellable(raw, secrets) };
    if (ended('Complete')) return { is: 'done', ...said };
    if (isOver) return { is: 'failed', ...said, ...whyFailed(pod, status) };
    if (!pod && neverHadPod(status)) {
      const events = await this.eventsOf(kubeconfig, namespace, name);
      if (isNotAccepted(job, events, Date.now())) {
        return { is: 'failed', ...said, ...NOT_ACCEPTED };
      }
    }
    // Given up only as it was read: one that got what it waits for meanwhile goes on.
    const inVain = await this.waitsInVain(kubeconfig, namespace, pod);
    if (
      inVain &&
      (await this.k8s.deletePodAsSeen(kubeconfig, namespace, pod.metadata))
    ) {
      return { is: 'failed', ...said, ...inVain };
    }
    return { is: 'going', ...said };
  }

  /** Why one that has not started never will, or waits for a part of it that was killed, before its own deadline says so. */
  private async waitsInVain(
    kubeconfig: string,
    namespace: string,
    pod: StepPod | undefined,
  ): Promise<StepEnd | null> {
    if (!pod) return null;
    if (waitedTooLong(pod, Date.now())) return NO_SERVER;
    const stopped = whyHalfStopped(pod);
    if (stopped) return { reason: `${stopped}.`, untouched: false };
    const missing = imageNotArriving(pod);
    if (!missing) return null;
    const events = await this.eventsOf(
      kubeconfig,
      namespace,
      pod.metadata.name,
    );
    return willNotArrive(missing, events, Date.now())
      ? noImage(missing.image)
      : null;
  }

  private async eventsOf(kubeconfig: string, namespace: string, name: string) {
    try {
      return await this.k8s.listEventsFor(kubeconfig, namespace, name);
    } catch {
      return [];
    }
  }

  /** What it read is not kept once it is over. */
  forgetFiles(
    kubeconfig: string,
    namespace: string,
    run: Pick<DataRun, 'id' | 'kind'>,
  ): Promise<void> {
    return this.k8s.deleteResource(
      kubeconfig,
      'Secret',
      jobName(run),
      namespace,
    );
  }

  /** Takes away the jobs that are over, which would hold the volumes they used. True once none is left. */
  async clear(
    kubeconfig: string,
    namespace: string,
    which = DATA_JOB_LABEL,
  ): Promise<boolean> {
    for (const kind of ['Job', 'Secret']) {
      const found = await this.k8s.listResourcesOrThrow(
        kubeconfig,
        kind,
        which,
        namespace,
      );
      for (const { metadata } of found) {
        await this.k8s.deleteResource(
          kubeconfig,
          kind,
          metadata.name,
          namespace,
        );
      }
    }
    const pods = await this.k8s.listPodsByLabel(kubeconfig, namespace, which);
    return pods.length === 0;
  }

  private async logOf(
    kubeconfig: string,
    namespace: string,
    pod: StepPod | undefined,
    mustAnswer: boolean,
  ): Promise<string> {
    if (!pod?.status?.containerStatuses?.length) return '';
    // Asked for, it is an error each time and not an empty output.
    if (neverStarted(pod)) return '';
    try {
      return await this.k8s.getPodLogs(
        kubeconfig,
        pod.metadata.name,
        namespace,
        'step',
        mustAnswer ? ALL_LINES : LINES,
      );
    } catch (error) {
      if (mustAnswer) throw error;
      return '';
    }
  }

  /** Asked again, what is there already is what was asked for. */
  async once(create: () => Promise<void>): Promise<void> {
    try {
      await create();
    } catch (error) {
      if (statusOf(error) !== 409) throw error;
    }
  }
}

export const statusOf = (error: unknown): number | undefined => {
  const e = error as { code?: number; statusCode?: number; status?: number };
  return e.code ?? e.statusCode ?? e.status;
};
