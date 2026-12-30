import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { runningOf } from '../../../applications/services/volume-pause-lease.service';
import { SCHEDULED_JOB_LABEL } from '../../../applications/services/scheduled-job-mapping.util';
import { formatUtcMoment } from '../../../backups/utils/backup-cron.util';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import { CopyOfStack, copiesOf } from '../../release-hold';
import {
  InTheWay,
  MOST_FORESEEN_MINUTES,
  MOST_STOPPED_MINUTES,
  StopCheck,
  USUAL_CLOSING_SECONDS,
  isStopOpen,
} from './original-stop.core';
import {
  runsMeanwhile,
  saidOfRuns,
  whyLost,
  whyUnknown,
} from './original-stop-runs.core';
import {
  OpenStopsService,
  isHeldBy,
  isPastItsTime,
} from './open-stops.service';

/** Kept to by the server, which then ends it by force. */
const PAST_CLOSING_MS = 60_000;

/** By their id and the application they belong to, as each space has them. */
export const ofApps = (ids: string[]) => `flui-app-id in (${ids.join(',')})`;

export function bySpace(apps: ApplicationEntity[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const { id, k8sNamespace } of apps) {
    found.set(k8sNamespace, [...(found.get(k8sNamespace) ?? []), id]);
  }
  return found;
}

export const nameOf = ({ componentName, name }: ApplicationEntity): string =>
  componentName ?? name;

/**
 * Whether the original can be stopped and started again as it was, looked at
 * before anybody says yes and once more right before it is stopped.
 */
@Injectable()
export class OriginalStopCheckService {
  private readonly logger = new Logger(OriginalStopCheckService.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly k8s: KubernetesService,
    private readonly open: OpenStopsService,
  ) {}

  /** For a plan, which is still of use when the cluster does not answer. */
  async foresee(
    kubeconfig: string,
    stackId: string,
    stopped: ApplicationEntity[],
    own: string | null,
  ): Promise<StopCheck> {
    try {
      const other = await this.otherOf(kubeconfig, stackId, own);
      const found = await this.look(kubeconfig, stackId, stopped);
      return other ? { ...found, inTheWay: other } : found;
    } catch (error) {
      this.logger.warn(`Not known whether it can be stopped: ${error.message}`);
      return {
        inTheWay: {
          why: 'Flui could not look at what of the original runs now, because its cluster did not answer. Try again in a few minutes.',
        },
        closingSeconds: USUAL_CLOSING_SECONDS,
        noted: [],
      };
    }
  }

  async look(
    kubeconfig: string,
    stackId: string,
    stopped: ApplicationEntity[],
  ): Promise<StopCheck> {
    const gone = stopped.find((a) => a.stackId !== stackId);
    const queued = stopped.find((a) => a.scaling?.enabled && a.scaling.queue);
    const pods = await this.podsOf(kubeconfig, stopped);
    const runs = runsMeanwhile(await this.schedulesOf(kubeconfig, stopped));
    let inTheWay: StopCheck['inTheWay'];
    if (gone) {
      inTheWay = {
        why: `"${nameOf(gone)}" is no longer in the stack this copy comes from, so nothing would keep other work from beginning on it while it is stopped.`,
      };
    } else if (queued) {
      inTheWay = {
        why: `"${nameOf(queued)}" is started by the messages in its queue, so it would start again while the original is stopped.`,
      };
    } else {
      inTheWay =
        (await this.unreachable(kubeconfig, pods)) ??
        closing(pods) ??
        slowest(pods) ??
        (runs.unknown.length ? { why: whyUnknown(runs) } : null) ??
        (runs.lost && {
          why: whyLost(runs),
          awaited: `the run of "${runs.lost.schedule.name}" at ${formatUtcMoment(runs.lost.at)} to be over`,
        });
    }
    return {
      inTheWay,
      closingSeconds: Math.max(USUAL_CLOSING_SECONDS, ...pods.map(closesIn)),
      noted: saidOfRuns(runs),
    };
  }

  /**
   * Why another copy of the same stack comes first: one the original is
   * stopped for, or that was asked for it before this one. Both would wait for
   * each other to end otherwise.
   */
  async otherOf(
    kubeconfig: string,
    stackId: string,
    own: string | null,
    asked = new Date(Date.now()).toISOString(),
  ): Promise<InTheWay | null> {
    const all = await copiesOf(this.applications.manager, stackId);
    const others = all.filter((copy) => copy.id !== own);
    for (const copy of others.filter(isHeldBy)) {
      if (!isPastItsTime(copy)) {
        return { why: takesTurns(copy, 'has the original stopped now') };
      }
      const found = await this.open.look(copy, kubeconfig);
      if (found === 'stopped') {
        return {
          why: `The original was stopped for another copy of it, "${copy.name}", and not all of it started again yet. Flui goes on trying. Ask for it again once it runs.`,
        };
      }
      if (found === 'unseen') {
        return {
          why: `The original was stopped for another copy of it, "${copy.name}", and Flui could not see whether it runs again, because its cluster did not answer. Try again in a few minutes.`,
          awaited: 'the cluster to say whether the original runs',
        };
      }
    }
    const first = others.find(
      (copy) =>
        !isHeldBy(copy) &&
        waitsToStop(copy) &&
        [copy.realData.at, copy.id].join() < [asked, own ?? ''].join(),
    );
    return first
      ? { why: takesTurns(first, 'is to stop the original too') }
      : null;
  }

  private async podsOf(
    kubeconfig: string,
    apps: ApplicationEntity[],
  ): Promise<Pod[]> {
    const all: Pod[] = [];
    for (const [space, ids] of bySpace(apps)) {
      const found: Array<Omit<Pod, 'app'>> = await this.k8s.listPodsByLabel(
        kubeconfig,
        space,
        ofApps(ids),
      );
      for (const pod of found) {
        const isRun = pod.metadata?.ownerReferences?.some(
          (o) => o.kind === 'Job',
        );
        if (isRun || ['Succeeded', 'Failed'].includes(pod.status?.phase)) {
          continue;
        }
        const app = apps.find(
          (a) => a.id === pod.metadata?.labels?.['flui-app-id'],
        );
        all.push({ ...pod, app: app ? nameOf(app) : space });
      }
    }
    return all;
  }

  private async schedulesOf(kubeconfig: string, apps: ApplicationEntity[]) {
    const all = [];
    for (const [space, ids] of bySpace(apps)) {
      const found = await this.k8s.listResourcesOrThrow(
        kubeconfig,
        'CronJob',
        ofApps(ids),
        space,
      );
      for (const { metadata, spec } of found) {
        if (!runningOf({ kind: 'CronJob', spec })) continue;
        const { labels = {}, name } = metadata;
        const app = apps.find((a) => a.id === labels['flui-app-id']);
        all.push({
          name: labels[SCHEDULED_JOB_LABEL] ?? name,
          app: nameOf(app),
          cron: spec.schedule,
          timeZone: spec.timeZone,
        });
      }
    }
    return all;
  }

  private async unreachable(
    kubeconfig: string,
    pods: Pod[],
  ): Promise<InTheWay | null> {
    if (!pods.length) return null;
    const silent = new Set(
      (await this.k8s.listNodes(kubeconfig))
        .filter(
          ({ status }) =>
            status?.conditions?.find((c) => c.type === 'Ready')?.status !==
            'True',
        )
        .map((n) => n.metadata?.name),
    );
    const on = pods.find(
      ({ status, spec }) =>
        status?.phase === 'Unknown' || silent.has(spec?.nodeName),
    );
    return (
      on && {
        why: `The server "${on.app}" of the original runs on does not answer, so nobody could tell whether it stopped. Ask for it again once that server is back.`,
      }
    );
  }
}

interface Pod {
  app: string;
  metadata?: {
    labels?: Record<string, string>;
    ownerReferences?: Array<{ kind: string }>;
    deletionTimestamp?: Date | string;
  };
  spec?: { nodeName?: string; terminationGracePeriodSeconds?: number };
  status?: { phase?: string };
}

/** What closes already belongs to something else that goes on in it, and may never be over. */
function closing(pods: Pod[]): InTheWay | null {
  const last = pods.find((p) => p.metadata?.deletionTimestamp);
  if (!last) return null;
  const due = new Date(last.metadata.deletionTimestamp).getTime();
  const isStuck = Date.now() > due + PAST_CLOSING_MS;
  return {
    why: `A program of "${last.app}" of the original is closing${isStuck ? ' and does not end' : ''}, and the original could not start again beside it. Ask for it again once it is gone.`,
    ...(isStuck
      ? {}
      : { awaited: `a program of "${last.app}" of the original to close` }),
  };
}

const closesIn = ({ spec }: Pod): number =>
  spec?.terminationGracePeriodSeconds ?? 0;

function slowest(pods: Pod[]): InTheWay | null {
  const slow = pods.find((p) => closesIn(p) > MOST_FORESEEN_MINUTES * 60);
  return (
    slow && {
      why: `"${slow.app}" may take ${Math.ceil(closesIn(slow) / 60)} minutes to close, which is too near the ${MOST_STOPPED_MINUTES} Flui stops an original for.`,
    }
  );
}

const takesTurns = ({ name }: CopyOfStack, does: string): string =>
  `Another copy of it, "${name}", ${does}, and only one can at a time. Ask for it again once that copy is over.`;

/** It was asked for, and the original did not stop for it yet. */
const waitsToStop = ({ isBeingMade, realData, data }: CopyOfStack): boolean => {
  if (!realData?.stopOriginal || !isBeingMade) return false;
  const isNew = (data?.renewed ?? 0) < realData.generation;
  const { state, stop } = data?.real ?? {};
  return isNew || (state === 'copying' && (!stop || isStopOpen(stop)));
};
