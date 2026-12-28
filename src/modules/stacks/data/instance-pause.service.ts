import { Injectable } from '@nestjs/common';
import type { V1Pod } from '@kubernetes/client-node';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { AppAutoscalingService } from '../../applications/services/app-autoscaling.service';
import { AppManagementService } from '../../applications/services/app-management.service';
import type { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { DATA_JOB_LABEL } from '../../infrastructure/egress/egress-policy.core';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import type { SnapshotComponent } from '../core/stack-snapshot.core';
import {
  CopyComponentsService,
  rowOf,
} from '../executor/copy-components.service';
import { isOver } from '../executor/pass';
import type { DataMark } from '../executor/release-step.core';
import type { DataWork } from './data-work';
import {
  InstanceSchedulesService,
  unlessGone,
} from './instance-schedules.service';
import {
  NotStoppedError,
  PodThere,
  SCHEDULE,
  STARTS_IN_MS,
  ScheduledRun,
  Waiting,
  opened,
  waitedSince,
} from './still-there.core';
import type { SavedVolume } from './volume-copies.core';

type Stopping = Waiting &
  Pick<DataWork, 'kubeconfig'> & { assertCurrent: () => Promise<void> };

type Volume = Pick<SavedVolume, 'app' | 'claim'>;

const MOST_ROUNDS = 3;
const OPENED = 'what has its data open';

/** Of the application itself, and nobody asked it to close. */
const isUp = ({ metadata }: PodThere): boolean =>
  !metadata?.deletionTimestamp && !metadata?.labels?.[SCHEDULE];

/** Which of these volumes a pod has, but for the jobs Flui works on the data with. */
const claimOf = (
  { metadata, spec, status }: V1Pod,
  claims: string[],
  mayRead: boolean,
): string | undefined => {
  if (['Succeeded', 'Failed'].includes(status?.phase)) return undefined;
  if (metadata?.labels?.[DATA_JOB_LABEL]) return undefined;
  const has = (spec?.volumes ?? []).filter(({ persistentVolumeClaim: of }) =>
    claims.includes(of?.claimName),
  );
  const over = new Set(
    (status?.initContainerStatuses ?? [])
      .filter((c) => c.state?.terminated?.exitCode === 0)
      .map((c) => c.name),
  );
  const programs = [
    ...(spec?.initContainers ?? []).filter((c) => !over.has(c.name)),
    ...(spec?.containers ?? []),
  ];
  return has.find(
    ({ name, persistentVolumeClaim: of }) =>
      mayRead ||
      (!of.readOnly &&
        programs.some((c) =>
          c.volumeMounts?.some((m) => m.name === name && !m.readOnly),
        )),
  )?.persistentVolumeClaim.claimName;
};

/** Stops what uses a database while a step works on it, and gives each application back what it had. */
@Injectable()
export class InstancePauseService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly components: CopyComponentsService,
    private readonly management: AppManagementService,
    private readonly autoscaling: AppAutoscalingService,
    private readonly k8s: KubernetesService,
    private readonly schedules: InstanceSchedulesService,
  ) {}

  /**
   * Those not stopped yet; none once nothing of them runs any more. One that
   * somebody stopped stays as it is, unless its data is made again, and is
   * waited for too: it may still be writing while it closes. Throws
   * `NotStoppedError` once one has been waited for too long.
   */
  async stop(
    w: DataWork,
    all: SnapshotComponent[],
    { startsAfter = false } = {},
  ): Promise<string[]> {
    const apps = all.map((component) => rowOf(component, w.work));
    const left = await this.stopAll(
      { ...w, assertCurrent: w.work.assertCurrent },
      apps,
      {
        startsAfter,
        labelOf: (app) => all[apps.indexOf(app)].label,
      },
    );
    return all.filter((_, i) => left.includes(apps[i])).map((c) => c.label);
  }

  /** The same for the applications there are, whatever the instance is a copy of. */
  async stopAll(
    w: Stopping,
    apps: ApplicationEntity[],
    {
      startsAfter = true,
      labelOf = (app: ApplicationEntity) => app.componentName,
    } = {},
  ): Promise<ApplicationEntity[]> {
    const left: ApplicationEntity[] = [];
    let late: NotStoppedError | null = null;
    for (const app of apps) {
      const latest = await this.components.latestOf(app);
      if (!latest) continue;
      const { replicas: before } = (latest.metadata ?? {}) as DataMark;
      const paused = w.data.paused[app.id] === latest.id;
      const wasStopped = !startsAfter && !app.replicas && !before;
      if (!paused && !wasStopped) {
        // Written first: one stopped and forgotten would stay stopped.
        this.remember(w, app, latest);
        w.data.paused[app.id] = latest.id;
        await w.save();
      }
      await this.holdSchedules(w, app);
      if (app.replicas !== 0) {
        await w.assertCurrent();
        // Its release may have ended before anything was there to stop.
        await unlessGone(this.management.stop(app.id));
        app.replicas = 0;
      }
      const runs = await this.schedules.goingOf(w.kubeconfig, app);
      const pods = await this.k8s.listPodsByLabel(
        w.kubeconfig,
        app.k8sNamespace,
        `flui-app-id=${app.id}`,
      );
      // One that never started counts too: nothing keeps it from starting now.
      const there = pods.filter(
        (p) => !['Succeeded', 'Failed'].includes(p.status?.phase),
      );
      if (app.replicas === 0 && there.some(isUp)) {
        // Something else started it: what was asked for before is not enough.
        await w.assertCurrent();
        await unlessGone(this.management.stop(app.id));
      }
      const isThere = there.length + runs.length > 0;
      if (isThere) left.push(app);
      const since = await waitedSince(w, app.id, isThere);
      if (isOver(since)) {
        late ??= new NotStoppedError(labelOf(app), there, runs);
      }
      await this.dropNeverRan(w, app, since, { runs, pods: there });
    }
    if (late) throw late;
    return left;
  }

  /**
   * Whether what is copied is all of one moment: nothing of it was started
   * since all of it was stopped, which is remembered the first time this is
   * asked, and nothing else may write to its volumes. It looks at what would
   * have changed, and not only at what runs now. `anew` when `copied` is of no
   * use any more; `waits` for what has a volume open before there is any.
   */
  async undisturbed(
    w: DataWork,
    all: SnapshotComponent[],
    volumes: Volume[],
    copied: boolean,
  ): Promise<{ anew?: true; waits?: string }> {
    const of: Record<string, string> = {};
    for (const component of all) {
      const { id, k8sNamespace, slug, workloadKind } = rowOf(component, w.work);
      const found = await this.k8s.getResource(
        w.kubeconfig,
        workloadKind === 'StatefulSet' ? 'StatefulSet' : 'Deployment',
        slug,
        k8sNamespace,
      );
      const { uid = '', generation = 0 } = found?.metadata ?? {};
      of[id] = `${uid} ${generation}`;
    }
    const { generation } = w.held;
    const known = w.data.still;
    // Of an earlier request too: what that one copied is not copied again.
    const isKnown = !!known && Object.keys(known.of).length > 0;
    const moved =
      isKnown && Object.entries(of).some(([id, was]) => known.of[id] !== was);
    if (copied && (moved || (await this.whoHas(w, volumes)))) {
      return { anew: true };
    }
    const waits = await this.others(w, volumes);
    if (waits) return { waits };
    if (moved || !isKnown) {
      const rounds = known?.generation === generation ? known.rounds : 0;
      w.data.still = { generation, of, rounds };
      await w.save();
    }
    return {};
  }

  /** What is of no application of it and has one of these volumes open. Throws `NotStoppedError` once that was waited for too long. */
  async others(
    w: DataWork,
    volumes: Volume[],
    { mayRead = false } = {},
  ): Promise<string | null> {
    const found = await this.whoHas(w, volumes, mayRead);
    const since = await waitedSince(w, OPENED, !!found);
    if (!found) return null;
    const { pod, volume } = found;
    if (isOver(since)) {
      const component = w.work.snapshot.components.find(
        (c) => rowOf(c, w.work).id === volume.app,
      );
      throw opened(component.label, pod as PodThere);
    }
    return `"${pod.metadata?.name}" to let go of its data`;
  }

  private async whoHas(
    { kubeconfig, namespace }: DataWork,
    volumes: Volume[],
    mayRead = false,
  ): Promise<{ pod: V1Pod; volume: Volume } | null> {
    const claims = volumes.map((v) => v.claim);
    const pods = await this.k8s.listPodsByLabel(kubeconfig, namespace, '');
    for (const pod of pods) {
      const claim = claimOf(pod, claims, mayRead);
      if (claim) return { pod, volume: volumes.find((v) => v.claim === claim) };
    }
    return null;
  }

  /** What was copied while something ran is not of one moment, so it is copied once more. False once that was tried enough. */
  mayBeginAnew({ data, held }: DataWork): boolean {
    const { generation, rounds: done } = data.still ?? {};
    const rounds = (generation === held.generation ? done : 0) + 1;
    if (rounds > MOST_ROUNDS) return false;
    data.still = { generation: held.generation, of: {}, rounds };
    return true;
  }

  /** What does not run at all would be waited for without end: its image may never download. */
  private async dropNeverRan(
    { kubeconfig, assertCurrent }: Stopping,
    app: ApplicationEntity,
    since: string | undefined,
    { runs, pods }: { runs: ScheduledRun[]; pods: PodThere[] },
  ): Promise<void> {
    if (!since || Date.now() - new Date(since).getTime() < STARTS_IN_MS) return;
    await assertCurrent();
    await this.schedules.dropNeverRan(kubeconfig, app, runs, pods);
  }

  /**
   * For a database that goes on while a step works on it: nothing of its own
   * starts meanwhile. Those with a run that still goes on.
   */
  async quiet(w: DataWork, all: SnapshotComponent[]): Promise<string[]> {
    const left: string[] = [];
    const stopping = { ...w, assertCurrent: w.work.assertCurrent };
    for (const component of all) {
      const app = rowOf(component, w.work);
      await this.holdSchedules(stopping, app);
      const runs = await this.schedules.goingOf(w.kubeconfig, app);
      const since = await waitedSince(w, app.id, runs.length > 0);
      if (!runs.length) continue;
      const pods = await this.k8s.listPodsByLabel(
        w.kubeconfig,
        app.k8sNamespace,
        `flui-app-id=${app.id},flui.cloud/resource=scheduled-job`,
      );
      if (isOver(since)) throw new NotStoppedError(component.label, pods, runs);
      await this.dropNeverRan(stopping, app, since, { runs, pods });
      left.push(component.label);
    }
    return left;
  }

  /** Where it runs now, if it does. */
  async serverOf(
    { kubeconfig }: Pick<DataWork, 'kubeconfig'>,
    { id, k8sNamespace }: ApplicationEntity,
  ): Promise<string | undefined> {
    const pods = await this.k8s.listPodsByLabel(
      kubeconfig,
      k8sNamespace,
      `flui-app-id=${id},flui.cloud/resource!=scheduled-job`,
    );
    return pods.find((p) => p.status?.phase === 'Running')?.spec?.nodeName;
  }

  /** Whatever starts by itself could write to the data while Flui works on it. */
  private async holdSchedules(
    w: Stopping,
    app: ApplicationEntity,
  ): Promise<void> {
    if (!(await this.schedules.switchedOn([app])).length) return;
    const { suspended = [] } = w.data;
    if (!suspended.includes(app.id)) {
      w.data.suspended = [...suspended, app.id];
      await w.save();
    }
    await w.assertCurrent();
    await this.schedules.suspend(w.kubeconfig, [app], true);
  }

  /** Nothing is done to the data any more, so what starts by itself may again. */
  async letSchedulesStart(w: DataWork): Promise<void> {
    const { suspended } = w.data;
    if (!suspended?.length) return;
    await w.work.assertCurrent();
    const apps = w.work.rows.applications.filter((a) =>
      suspended.includes(a.id),
    );
    await this.schedules.suspend(w.kubeconfig, apps, false);
    delete w.data.suspended;
    await w.save();
  }

  /** Back to what ran before: for when nothing touched the data after all. */
  async startAgain(w: DataWork): Promise<void> {
    for (const component of w.work.snapshot.components) {
      const app = rowOf(component, w.work);
      if (!w.data.paused[app.id]) continue;
      await w.work.assertCurrent();
      await this.management.start(app.id, true);
      app.replicas ||= 1;
      await this.giveBack(w, app);
    }
    await this.letSchedulesStart(w);
  }

  /** Several copies that start together would all change the database at once: one goes first. */
  async oneFirst(
    w: DataWork,
    app: ApplicationEntity,
    latest: InfrastructureOperationEntity | null,
  ): Promise<void> {
    const paused = !!latest && w.data.paused[app.id] === latest.id;
    const several = app.replicas > 1 || !!app.scaling?.enabled;
    const { replicas: before } = (latest?.metadata ?? {}) as DataMark;
    if (!several && !paused && !before) return;
    if (!w.data.copies[app.id]) {
      this.remember(w, app, latest);
      await w.save();
    }
    const one = {
      replicas: 1,
      ...(app.scaling?.enabled
        ? { scaling: { ...app.scaling, enabled: false } }
        : {}),
    };
    await this.applications.update(app.id, one as never);
    Object.assign(app, one);
  }

  /** The first copy runs, so the others may come. */
  async theOthers(w: DataWork, app: ApplicationEntity): Promise<void> {
    const had = w.data.copies[app.id];
    const wasPaused = app.id in w.data.paused;
    if (had || wasPaused) await this.giveBack(w, app);
  }

  private async giveBack(w: DataWork, app: ApplicationEntity): Promise<void> {
    const had = w.data.copies[app.id];
    if (had?.scaling) {
      await this.applications.update(app.id, { scaling: had.scaling } as never);
      app.scaling = had.scaling;
      await this.autoscaling.reconcile(app);
    }
    if (had?.replicas > 1) {
      await this.management.applyReplicas(app.id, had.replicas, true);
      app.replicas = had.replicas;
    }
    delete w.data.copies[app.id];
    delete w.data.paused[app.id];
    await w.save();
  }

  private remember(
    { data }: Pick<DataWork, 'data'>,
    app: ApplicationEntity,
    latest: InfrastructureOperationEntity | null,
  ): void {
    const { replicas } = (latest?.metadata ?? {}) as DataMark;
    data.copies[app.id] ??= {
      replicas: app.replicas || replicas || 1,
      ...(app.scaling?.enabled ? { scaling: app.scaling } : {}),
    };
  }
}
