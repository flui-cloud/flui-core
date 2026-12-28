import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ScheduledJobEntity } from '../../applications/entities/scheduled-job.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { neverHadPod } from './step-job.core';
import { PodThere, SCHEDULE, ScheduledRun, neverRan } from './still-there.core';

/** The scheduled jobs of a copy: they start by themselves, whether their application runs or not. */
@Injectable()
export class InstanceSchedulesService {
  constructor(
    @InjectRepository(ScheduledJobEntity)
    private readonly jobs: Repository<ScheduledJobEntity>,
    private readonly k8s: KubernetesService,
  ) {}

  /** Those switched off by a person stay off: their record says so. */
  switchedOn(apps: Array<Pick<ApplicationEntity, 'id'>>) {
    return this.jobs.find({
      where: { applicationId: In(apps.map((a) => a.id)), enabled: true },
    });
  }

  async suspend(
    kubeconfig: string,
    apps: Array<Pick<ApplicationEntity, 'id' | 'k8sNamespace'>>,
    suspend: boolean,
  ): Promise<void> {
    for (const job of await this.switchedOn(apps)) {
      const app = apps.find((a) => a.id === job.applicationId);
      await unlessGone(
        this.k8s.mergePatchObject(kubeconfig, {
          apiVersion: 'batch/v1',
          kind: 'CronJob',
          metadata: { name: job.resourceName, namespace: app.k8sNamespace },
          spec: { suspend },
        }),
      );
    }
  }

  /** One that is about to begin, or between two tries, has nothing running and will. */
  async goingOf(
    kubeconfig: string,
    { id, k8sNamespace }: Pick<ApplicationEntity, 'id' | 'k8sNamespace'>,
  ): Promise<ScheduledRun[]> {
    const runs: ScheduledRun[] = await this.k8s.listResourcesOrThrow(
      kubeconfig,
      'Job',
      `flui-app-id=${id},flui.cloud/resource=scheduled-job`,
      k8sNamespace,
    );
    return runs.filter(
      ({ status }) =>
        !status?.conditions?.some(
          (c) => ['Complete', 'Failed'].includes(c.type) && c.status === 'True',
        ),
    );
  }

  /**
   * Takes away the runs nothing of ever ran, each only if it is still as it
   * was read: one that started meanwhile goes on, and is waited for.
   */
  async dropNeverRan(
    kubeconfig: string,
    { k8sNamespace }: Pick<ApplicationEntity, 'k8sNamespace'>,
    runs: ScheduledRun[],
    pods: PodThere[],
  ): Promise<void> {
    const runOf = ({ metadata }: PodThere) => metadata?.labels?.['job-name'];
    const stay = new Set<string>();
    for (const { metadata, status } of runs) {
      const own = pods.filter((p) => runOf(p) === metadata.name);
      const goes =
        neverHadPod(status) &&
        own.every(neverRan) &&
        (await this.k8s.deleteJobAsSeen(kubeconfig, k8sNamespace, metadata));
      if (!goes) stay.add(metadata.name);
    }
    for (const pod of pods) {
      if (!pod.metadata?.labels?.[SCHEDULE] || stay.has(runOf(pod))) continue;
      if (!neverRan(pod)) continue;
      await this.k8s.deletePodAsSeen(kubeconfig, k8sNamespace, pod.metadata);
    }
  }
}

/** Its workload was never made, or is gone: there is nothing to stop or start. */
export async function unlessGone(call: Promise<unknown>): Promise<void> {
  try {
    await call;
  } catch (error) {
    const gone =
      error instanceof NotFoundException ||
      (error as { code?: number }).code === 404;
    if (!gone) throw error;
  }
}
