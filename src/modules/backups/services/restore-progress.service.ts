/* eslint-disable sonarjs/publicly-writable-directories --
   The paths are inside a container nobody else is in. */
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { V1Pod } from '@kubernetes/client-node';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  containerAtWork,
  timesRestarted,
} from '../../applications/utils/still-restoring.util';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';

const MINUTE = 60_000;
const LOOK_EVERY_MS = MINUTE;
/** A database that wrote nothing for this long is not being restored any more. */
export const RESTORE_IDLE_MS = 30 * MINUTE;
export const RESTORE_LIMIT_MS = 12 * 60 * MINUTE;
const MAX_RESTARTS = 3;
/** Where a restore writes beside the data itself. */
const WORK_DIR = '/var/tmp/flui-restore';

export interface RestoreLook {
  ready: boolean;
  /** Why it will not get any further, or null while it may. */
  stopped: string | null;
}

interface Found {
  app: ApplicationEntity;
  kubeconfig: string;
  pods: V1Pod[];
}

const SECOND_LOOK_MS = 10_000;

const isLayingDown = (pod: V1Pod): boolean =>
  !!pod.status?.initContainerStatuses?.some(
    ({ ready, state }) =>
      !ready &&
      (state?.running ||
        state?.terminated?.exitCode ||
        state?.waiting?.reason === 'CrashLoopBackOff'),
  );

const hasStarted = (pod: V1Pod): boolean =>
  [
    ...(pod.status?.initContainerStatuses ?? []),
    ...(pod.status?.containerStatuses ?? []),
  ].some(
    ({ state, lastState, restartCount }) =>
      state?.running ||
      state?.terminated ||
      lastState?.terminated ||
      restartCount,
  );

/** The last file that is laid down of a PostgreSQL, which has nothing without it. */
const HAS_NOTHING =
  '[ -z "$PGDATA" ] || [ -s "$PGDATA/global/pg_control" ] || echo FLUI_NOTHING';

const isReady = (pod: V1Pod): boolean =>
  !pod.metadata?.deletionTimestamp &&
  !!pod.status?.conditions?.some(
    (c) => c.type === 'Ready' && c.status === 'True',
  );

/** Tells a restore that takes long from one that does nothing any more. */
@Injectable()
export class RestoreProgressService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly encryption: EncryptionService,
    private readonly k8s: KubernetesService,
  ) {}

  follow(appId: string): () => Promise<RestoreLook> {
    const since = Date.now();
    // Only what was seen of it: while nobody could look, it may have gone on.
    let quietFor = 0;
    let askedAt: number | null = null;
    return async () => {
      const now = Date.now();
      const found = await this.podsOf(appId).catch(() => null);
      const pods = found?.pods ?? [];
      const ready = pods.some(isReady);
      if (
        !ready &&
        pods.some((pod) => timesRestarted(pod, found.app.slug) >= MAX_RESTARTS)
      ) {
        return { ready: false, stopped: 'It starts over and over.' };
      }
      if (askedAt === null || now - askedAt >= LOOK_EVERY_MS) {
        const wrote = found && (await this.anyWroteLately(found));
        if (wrote) quietFor = 0;
        else if (wrote === false) quietFor += now - (askedAt ?? since);
        askedAt = now;
      }
      if (quietFor >= RESTORE_IDLE_MS) {
        return {
          ready,
          stopped: `Nothing of it changed for ${RESTORE_IDLE_MS / MINUTE} minutes.`,
        };
      }
      if (now - since >= RESTORE_LIMIT_MS) {
        return {
          ready,
          stopped: `It was not done after ${RESTORE_LIMIT_MS / MINUTE / 60} hours.`,
        };
      }
      return { ready, stopped: null };
    };
  }

  /**
   * False only when it is certain that it does not: what lays the data down is
   * still at it, or keeps failing, or never started. On a volume that has its
   * data that passes in a moment, so it is seen twice.
   */
  async mayHaveData(appId: string, cameUp = true): Promise<boolean> {
    for (let looks = 0; looks < 2; looks++) {
      if (looks) await new Promise((r) => setTimeout(r, SECOND_LOOK_MS));
      const found = await this.podsOf(appId);
      if (!found.pods.length) return cameUp;
      for (const pod of found.pods) {
        if (!cameUp && !hasStarted(pod)) continue;
        if (isLayingDown(pod)) continue;
        if (!(await this.holdsNothing(found, pod))) return true;
      }
    }
    return false;
  }

  private async podsOf(appId: string): Promise<Found> {
    const app = await this.apps.findOne({ where: { id: appId } });
    const cluster = await this.clusters.findOne({
      where: { id: app?.clusterId },
    });
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const pods = await this.k8s.listPodsByLabel(
      kubeconfig,
      app.k8sNamespace,
      `flui-app-id=${appId}`,
    );
    return { app, kubeconfig, pods };
  }

  /** Null when none did and one of them could not be looked into. */
  private async anyWroteLately(found: Found): Promise<boolean | null> {
    let wrote: boolean | null = false;
    for (const pod of found.pods) {
      const one = await this.wroteLately(found, pod);
      if (one) return true;
      if (one === null) wrote = null;
    }
    return wrote;
  }

  private async wroteLately(found: Found, pod: V1Pod): Promise<boolean | null> {
    const { app } = found;
    const container =
      containerAtWork(pod) ?? (isReady(pod) ? app.slug : undefined);
    if (!container) return false;
    const folders = (app.volumes ?? []).map((v) => v.mountPath);
    const out = await this.ask(found, pod, container, [
      'find "$@" -mmin -3 2>/dev/null | head -n 1',
      'sh',
      ...folders,
      WORK_DIR,
    ]);
    return out === null ? null : out.trim() !== '';
  }

  /** Of a database that lays its data down itself, before it answers. */
  private async holdsNothing(found: Found, pod: V1Pod): Promise<boolean> {
    const { slug } = found.app;
    if (containerAtWork(pod) !== slug) return false;
    const out = await this.ask(found, pod, slug, [HAS_NOTHING]);
    return !!out?.includes('FLUI_NOTHING');
  }

  /** Null when it could not be asked. */
  private ask(
    { app, kubeconfig }: Found,
    pod: V1Pod,
    container: string,
    script: string[],
  ): Promise<string | null> {
    return this.k8s
      .execInPod(
        kubeconfig,
        app.k8sNamespace,
        `flui-app-id=${app.id}`,
        container,
        ['sh', '-c', ...script],
        pod.metadata.name,
      )
      .catch(() => null);
  }
}
