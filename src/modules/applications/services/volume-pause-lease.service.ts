import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import {
  NOT_PAUSED,
  PAUSED_AT_ANNOTATION,
  PAUSED_BY_ANNOTATION,
  PAUSED_LABEL,
  PAUSED_REPLICAS_ANNOTATION,
  PAUSED_UNTIL_ANNOTATION,
} from '../../infrastructure/shared/utils/volume-pause-marks';
import { apiVersionForKind } from '../../infrastructure/shared/utils/kube-api-version.util';
import { API_INSTANCE_ID } from '../../../common/instance/api-instance';

/**
 * Which pauses a sweep may undo. `expired`: past the TTL, whoever took them.
 * `mine`: also those this copy took, at its shutdown. `orphaned`: also those
 * whose copy no longer exists, given the copies that are alive.
 */
export type PauseSweep =
  | { mode: 'expired' }
  | { mode: 'mine' }
  | { mode: 'orphaned'; alive: Set<string> };

/**
 * How long a pause may outlive the thing that took it.
 *
 * The copy Job is killed by its own `activeDeadlineSeconds`, so a lease older
 * than that plus a margin belongs to a copy that is no longer running, whatever
 * the process that started it believes. Releasing it is always the right call.
 */
export const PAUSE_LEASE_TTL_MS = 45 * 60 * 1000;

/**
 * What became of an application stopped for a copy, once the copy is over.
 * `stayed`: nothing of it ran until then, also when somebody stopped it for
 * good or removed it. `restarted`: it ran, so it may have written meanwhile.
 * `unknown`: the cluster did not say.
 */
export type PauseOutcome = 'stayed' | 'restarted' | 'unknown';

/** How long to wait before each try at starting an application again. */
const RELEASE_TRIES_MS = [0, 2_000, 10_000, 20_000, 30_000];

/** What can be stopped, a schedule by starting nothing more. */
export const PAUSABLE = ['Deployment', 'StatefulSet', 'CronJob'] as const;

/** A sweep comes every 10 minutes. */
const LEFT_BEHIND_MS = 12 * 60 * 1000;

export interface PausedWorkload {
  kind: (typeof PAUSABLE)[number];
  name: string;
  namespace: string;
  /** How many ran. 1 for a schedule that was on. */
  replicas: number;
  /** As written on it, which tells this pause from any later one. */
  pausedAt?: string;
  /** Of what it is to run, once it was stopped: any later start leaves another one. */
  generation?: number;
}

/**
 * Stops the writers of a volume so it can be copied at rest, and guarantees
 * they come back.
 *
 * The guarantee is the whole point, and it is why the pause is not a
 * `try/finally` around the copy. A `finally` restores the workload when this
 * process lives long enough to run it; if the API is killed between the
 * scale-down and the scale-up, the application stays at zero replicas and
 * nothing anywhere remembers that it should not be. An application left down by
 * a backup is a far worse outcome than an inconsistent copy.
 *
 * So the lease is written onto the workload itself before it is scaled: it
 * survives this process dying, it is visible to anyone with kubectl, and it
 * sits on the object that needs restoring. Recovery is idempotent and keyed on
 * that annotation, and runs from four places — the copy's own path, a sweep at
 * boot, a periodic sweep for leases past their TTL, and the shutdown hook. Any
 * one of them is enough; the TTL is what bounds the outage when all the others
 * are gone.
 */
@Injectable()
export class VolumePauseLeaseService {
  private readonly logger = new Logger(VolumePauseLeaseService.name);

  /** Pauses whose copy is over and that the cluster did not let go of yet. */
  private readonly overdue = new Set<string>();

  constructor(private readonly k8s: KubernetesService) {}

  /**
   * Scales down every workload holding the volume, and waits for the pods to
   * actually be gone.
   *
   * Refuses rather than half-pausing: a writer this cannot stop makes the
   * whole exercise a lie, and the caller should be told before anything moves.
   * What fails after something moved gives back what was stopped: who called
   * this never learns of it.
   */
  async acquire(
    kubeconfig: string,
    namespace: string,
    pvcName: string,
  ): Promise<PausedWorkload[]> {
    const pods = await this.k8s.findPodsMountingPvcDetailed(
      kubeconfig,
      namespace,
      pvcName,
    );
    const unreachable = pods.filter((p) => p.phase === 'Unknown');
    if (unreachable.length > 0) {
      throw new BadRequestException(
        `Cannot pause ${pvcName}: the node running ${unreachable
          .map((p) => p.name)
          .join(', ')} cannot be reached, so scaling to zero would not stop ` +
          'it writing. Wait for the node to recover, or take the copy with ' +
          '--allow-inconsistent.',
      );
    }

    const workloads = await this.k8s.findWorkloadsMountingPvc(
      kubeconfig,
      namespace,
      pvcName,
    );
    const scalablePods = new Set<string>();
    for (const workload of workloads) {
      for (const pod of pods) {
        if (pod.ownerRootName === workload.name) scalablePods.add(pod.name);
      }
    }
    // A pod held by a Job, a DaemonSet or no controller at all cannot be
    // scaled down, so pausing the Deployments around it would report a quiet
    // volume while that pod kept writing.
    const unstoppable = pods.filter((p) => !scalablePods.has(p.name));
    if (unstoppable.length > 0) {
      throw new BadRequestException(
        `Cannot pause ${pvcName}: ${unstoppable
          .map((p) => `${p.name} (${p.ownerRootKind ?? 'no controller'})`)
          .join(', ')} holds it and is not something Flui can scale down. ` +
          'Stop it yourself, or take the copy with --allow-inconsistent.',
      );
    }

    const paused: PausedWorkload[] = [];
    try {
      for (const { kind, name } of workloads) {
        await this.stop(kubeconfig, { kind, name, namespace }, paused);
      }
      await this.waitUntilNoPodsHold(kubeconfig, namespace, pvcName);
    } catch (err) {
      await this.release(kubeconfig, paused);
      throw err;
    }
    this.logger.log(
      `[pause] ${namespace}/${pvcName}: paused ${paused
        .map((w) => `${w.kind}/${w.name}@${w.replicas}`)
        .join(', ')}`,
    );
    return paused;
  }

  /**
   * A copy that begins while another one has the application stopped would find
   * no writer, and go on once it runs again as if there were still none.
   */
  async assertNotPaused(
    kubeconfig: string,
    namespace: string,
    pvcName: string,
  ): Promise<void> {
    for (const { kind, name } of await this.k8s.findWorkloadsMountingPvc(
      kubeconfig,
      namespace,
      pvcName,
    )) {
      assertNoOtherPause(
        await this.k8s.getResource(kubeconfig, kind, name, namespace),
      );
    }
  }

  /**
   * Stops these for a copy that lasts longer than one call, until the given
   * moment, or later when one has files and its last pod does not close. This
   * copy of the API starts them again then, and a sweep does when it is gone.
   * All or none: what fails gives back the rest, and a conflict says that all of
   * it was, and that another copy has it.
   */
  async hold(
    kubeconfig: string,
    workloads: ReadonlyArray<PausedWorkload>,
    { at, until }: { at: string; until: string },
  ): Promise<void> {
    const paused: PausedWorkload[] = [];
    setTimeout(
      () => void this.release(kubeconfig, paused),
      Math.max(Date.parse(until) - Date.now(), 0),
    ).unref();
    try {
      for (const workload of workloads) {
        await this.stop(kubeconfig, workload, paused, { at, until });
      }
    } catch (err) {
      if (await this.letGo(kubeconfig, paused)) throw err;
      throw new Error(`Part of it is still stopped. ${err?.message}`);
    }
  }

  /** Gives these back at once, or says that not all of them could be: a sweep goes on with those. */
  async letGo(
    kubeconfig: string,
    workloads: ReadonlyArray<PausedWorkload>,
  ): Promise<boolean> {
    return (await this.releaseOnce(kubeconfig, workloads)).length === 0;
  }

  /** Whether each is still stopped by this very pause. Once started by anybody, it never is again. */
  async arePaused(
    kubeconfig: string,
    workloads: ReadonlyArray<PausedWorkload>,
  ): Promise<boolean> {
    for (const workload of workloads) {
      const { kind, name, namespace, pausedAt, generation } = workload;
      const live = await this.k8s.getResource(
        kubeconfig,
        kind,
        name,
        namespace,
      );
      const marks = live?.metadata?.annotations ?? {};
      if (marks[PAUSED_AT_ANNOTATION] !== pausedAt) return false;
      if (runningOf(live) > 0) return false;
      // Whatever starts it by its number alone leaves the marks where they are.
      if (generation && generation !== live.metadata?.generation) return false;
    }
    return true;
  }

  /** Whether any of these is left as this very pause stopped it. */
  async isAnyPaused(
    kubeconfig: string,
    workloads: ReadonlyArray<PausedWorkload>,
  ): Promise<boolean> {
    for (const { kind, name, namespace, pausedAt } of workloads) {
      const live = await this.k8s.getResource(
        kubeconfig,
        kind,
        name,
        namespace,
      );
      const marks = live?.metadata?.annotations ?? {};
      if (marks[PAUSED_AT_ANNOTATION] === pausedAt && !runningOf(live)) {
        return true;
      }
    }
    return false;
  }

  /** As `assertNotPaused`, once whatever has it stopped is over, for no longer than a sweep takes to end what was left behind. */
  async waitUntilNotPaused(
    kubeconfig: string,
    namespace: string,
    pvcName: string,
  ): Promise<void> {
    const until = Date.now() + LEFT_BEHIND_MS;
    for (;;) {
      try {
        return await this.assertNotPaused(kubeconfig, namespace, pvcName);
      } catch (err) {
        if (!(err instanceof ConflictException) || Date.now() > until)
          throw err;
      }
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }

  /** Marked and stopped in one write, on what was just read: another copy cannot do the same in between. */
  private stop(
    kubeconfig: string,
    { kind, name, namespace }: Omit<PausedWorkload, 'replicas'>,
    paused: PausedWorkload[],
    { at, until }: { at?: string; until?: string } = {},
  ): Promise<void> {
    const before = paused.length;
    return this.asSeen(async () => {
      paused.length = before;
      const live = await this.k8s.getResource(
        kubeconfig,
        kind,
        name,
        namespace,
      );
      if (!live) return;
      assertNoOtherPause(live);
      const wasPaused = !!live.metadata?.labels?.[PAUSED_LABEL];
      const replicas = runningOf(live) || (wasPaused && recordedOn(live)) || 0;
      if (replicas === 0) return;
      const pausedAt = at ?? new Date().toISOString();
      // Before it is asked: an answer that is lost may have stopped it.
      paused.push({
        kind,
        name,
        namespace,
        replicas,
        pausedAt,
        ...onceStopped({ ...live, kind }),
      });
      await this.k8s.mergePatchObject(kubeconfig, {
        apiVersion: apiVersionForKind(kind),
        kind,
        metadata: {
          name,
          namespace,
          resourceVersion: live.metadata?.resourceVersion,
          labels: { [PAUSED_LABEL]: 'true' },
          annotations: {
            [PAUSED_REPLICAS_ANNOTATION]: String(replicas),
            [PAUSED_AT_ANNOTATION]: pausedAt,
            [PAUSED_BY_ANNOTATION]: API_INSTANCE_ID,
            ...(until ? { [PAUSED_UNTIL_ANNOTATION]: until } : {}),
          },
        },
        spec: specFor(kind, 0),
      });
    });
  }

  /** Once more, from what is there now, when something else changed it since it was read. */
  private async asSeen(change: () => Promise<void>): Promise<void> {
    for (let left = 4; ; left -= 1) {
      try {
        return await change();
      } catch (err: any) {
        if (err?.code !== 409 || left === 0) throw err;
      }
    }
  }

  /**
   * Puts back exactly what was taken away, and says whether all of it had been
   * stopped until now. When it was not, what was copied is not at rest.
   *
   * Idempotent and keyed on the annotation, never on a remembered number: a
   * workload without the annotation is one nothing paused, and scaling it
   * would be inventing a replica count for someone else's object.
   */
  async release(
    kubeconfig: string,
    workloads: ReadonlyArray<PausedWorkload>,
  ): Promise<PauseOutcome> {
    const held = new Map<string, boolean | undefined>();
    let left = workloads;
    for (const waitMs of RELEASE_TRIES_MS) {
      if (left.length === 0) break;
      if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
      left = await this.releaseOnce(kubeconfig, left, held);
    }
    const found = new Set(workloads.map((w) => held.get(pauseKey(w))));
    if (found.has(false)) return 'restarted';
    return found.has(undefined) ? 'unknown' : 'stayed';
  }

  /** Those that could not be given back. A sweep of this copy takes them up whatever their age. */
  private async releaseOnce(
    kubeconfig: string,
    workloads: ReadonlyArray<PausedWorkload>,
    held = new Map<string, boolean | undefined>(),
  ): Promise<PausedWorkload[]> {
    const left: PausedWorkload[] = [];
    for (const workload of workloads) {
      const key = pauseKey(workload);
      try {
        await this.asSeen(() => this.giveBack(kubeconfig, workload, held));
        this.overdue.delete(key);
      } catch (err: any) {
        // Keep going: one workload that cannot be restored must not strand the
        // others, and the sweep will try this one again.
        left.push(workload);
        this.overdue.add(key);
        this.logger.error(
          `[pause] could not release ${workload.namespace}/${workload.kind}/${workload.name}: ${err?.message}`,
        );
      }
    }
    return left;
  }

  private async giveBack(
    kubeconfig: string,
    workload: PausedWorkload,
    held: Map<string, boolean | undefined>,
  ): Promise<void> {
    const { kind, name, namespace, pausedAt, generation } = workload;
    const key = pauseKey(workload);
    const live = await this.k8s.getResource(kubeconfig, kind, name, namespace);
    const marks = live?.metadata?.annotations ?? {};
    // Without a mark somebody else decided how many run. Another pause is not this one's to end.
    const isMarked = marks[PAUSED_REPLICAS_ANNOTATION] !== undefined;
    const isIts =
      isMarked && (!pausedAt || marks[PAUSED_AT_ANNOTATION] === pausedAt);
    const isStopped = !live || runningOf(live) === 0;
    // Another pause began since, so it ran in between.
    if (!held.has(key)) {
      const stayed = isStopped && (isIts || !isMarked);
      // Started and stopped again, or only changed while it was stopped.
      const isChanged =
        !isMarked && live && generation !== live.metadata?.generation;
      held.set(key, stayed && isChanged ? undefined : stayed);
    }
    if (!isIts) return;
    const replicas = recordedOn(live);
    const starts = isStopped && replicas !== null;
    if (
      starts &&
      kind === 'Deployment' &&
      !mayRunBeside(live) &&
      (await this.hasPods(kubeconfig, namespace, live))
    ) {
      // A StatefulSet waits by itself. This would run beside them, on the same volume.
      throw new Error(`its last pods are still stopping. ${WHILE_THEY_STOP}`);
    }
    await this.k8s.mergePatchObject(kubeconfig, {
      apiVersion: apiVersionForKind(kind),
      kind,
      metadata: {
        name,
        namespace,
        resourceVersion: live.metadata?.resourceVersion,
        ...NOT_PAUSED,
      },
      ...(starts ? { spec: specFor(kind, replicas) } : {}),
    });
    this.logger.log(
      `[pause] released ${namespace}/${kind}/${name} → ${replicas} replica(s)`,
    );
  }

  /**
   * Its scheduled jobs carry the same label and go on by themselves: only one
   * that has a volume of it is in the way.
   */
  private async hasPods(
    kubeconfig: string,
    namespace: string,
    live: any,
  ): Promise<boolean> {
    const labels = Object.entries<string>(
      live.spec?.selector?.matchLabels ?? {},
    );
    if (labels.length === 0) return false;
    const pods = await this.k8s.listPodsByLabel(
      kubeconfig,
      namespace,
      labels.map(([name, value]) => `${name}=${value}`).join(','),
    );
    const claims = claimsOf(live.spec?.template?.spec);
    return pods.some(
      ({ status, metadata, spec }) =>
        !['Succeeded', 'Failed'].includes(status?.phase ?? '') &&
        (!metadata?.ownerReferences?.some((o) => o.kind === 'Job') ||
          claimsOf(spec).some((claim) => claims.includes(claim))),
    );
  }

  /**
   * Resolves once every released workload reports all its replicas ready, or
   * false after the timeout. "Copied" is not "back": a database restarting
   * after a copy refuses connections for a while, and the person who asked
   * for the pause is owed the moment it answers again. False at once for what
   * somebody stopped or removed meanwhile: it does not come back.
   */
  async waitUntilReady(
    kubeconfig: string,
    workloads: ReadonlyArray<PausedWorkload>,
    timeoutMs = 3 * 60 * 1000,
    pollMs = 2_000,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (const workload of workloads) {
      for (;;) {
        const live = await this.k8s
          .getResource(
            kubeconfig,
            workload.kind,
            workload.name,
            workload.namespace,
          )
          .catch(() => undefined);
        const isBack = live && !live.metadata?.labels?.[PAUSED_LABEL];
        const wanted = live?.spec?.replicas ?? workload.replicas;
        if (live === null || (isBack && wanted === 0)) return false;
        if (isBack && (live.status?.readyReplicas ?? 0) >= wanted) break;
        if (Date.now() > deadline) return false;
        await new Promise((r) => setTimeout(r, pollMs));
      }
    }
    return true;
  }

  /** Finds every paused workload in a cluster and releases those `which` allows. */
  async sweep(kubeconfig: string, which: PauseSweep): Promise<number> {
    let released = 0;
    for (const kind of PAUSABLE) {
      const found = await this.k8s
        .listResourcesByLabelEverywhere(
          kubeconfig,
          kind,
          `${PAUSED_LABEL}=true`,
        )
        .catch(() => [] as any[]);
      for (const workload of found) {
        const annotations = workload?.metadata?.annotations ?? {};
        const pause: PausedWorkload = {
          kind,
          name: workload?.metadata?.name,
          namespace: workload?.metadata?.namespace,
          replicas: 0,
          pausedAt: annotations[PAUSED_AT_ANNOTATION],
        };
        if (
          !pauseIsReleasable(annotations, which) &&
          !this.overdue.has(pauseKey(pause))
        ) {
          continue;
        }
        const left = await this.releaseOnce(kubeconfig, [pause]);
        if (left.length === 0) released += 1;
      }
    }
    if (released > 0) {
      this.logger.warn(
        `[pause] swept ${released} workload(s) left paused by a copy that is no longer running`,
      );
    }
    return released;
  }

  private async waitUntilNoPodsHold(
    kubeconfig: string,
    namespace: string,
    pvcName: string,
  ): Promise<void> {
    // Terminating is not stopped. Postgres runs a checkpoint on SIGTERM and
    // writes throughout its grace period, so a copy that began at scale-to-0
    // would be a live copy with extra steps.
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      const holders = await this.k8s
        .findPodsMountingPvc(kubeconfig, namespace, pvcName)
        // No answer says nothing about who still writes.
        .catch(() => null);
      if (holders?.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    throw new ServiceUnavailableException(
      `The application did not stop in time, so ${pvcName} was not copied. ${WHILE_THEY_STOP}`,
    );
  }
}

/** How many run, or may start: a schedule that is on counts as one. */
export const runningOf = ({ kind, spec }: any): number =>
  kind === 'CronJob' || spec?.schedule
    ? Number(!spec?.suspend)
    : (spec?.replicas ?? 1);

/** What tells it was stopped only once: whatever else is asked of it changes this. */
export const onceStopped = (live: any): Pick<PausedWorkload, 'generation'> => {
  const { generation } = live.metadata ?? {};
  if (!generation) return {};
  return { generation: generation + (runningOf(live) === 0 ? 0 : 1) };
};

const specFor = (kind: PausedWorkload['kind'], replicas: number) =>
  kind === 'CronJob' ? { suspend: replicas === 0 } : { replicas };

/** Two servers on one volume break it, so an application is not started beside what is left of it. */
const WHILE_THEY_STOP =
  'The application stays stopped until they are gone, and then starts again by itself. Within an hour Flui starts it even if they are not.';

const claimsOf = (pod: any): string[] =>
  (pod?.volumes ?? []).flatMap(
    (v: any) => v?.persistentVolumeClaim?.claimName ?? [],
  );

const recordedOn = (live: any): number | null => {
  const replicas = Number.parseInt(
    live?.metadata?.annotations?.[PAUSED_REPLICAS_ANNOTATION] ?? '',
    10,
  );
  return Number.isFinite(replicas) ? replicas : null;
};

/** Another copy has it stopped now. */
export function isPausedByAnother(live: any): boolean {
  const { labels, annotations } = live?.metadata ?? {};
  return (
    !!labels?.[PAUSED_LABEL] &&
    !pauseIsReleasable(annotations ?? {}, { mode: 'expired' })
  );
}

function assertNoOtherPause(live: any): void {
  if (!isPausedByAnother(live)) return;
  throw new ConflictException(
    'The application is stopped while another copy of its data is taken. ' +
      'Try again once that one is over.',
  );
}

const pauseKey = ({ kind, namespace, name, pausedAt }: PausedWorkload) =>
  `${namespace}/${kind}/${name}@${pausedAt}`;

/** Longer than any copy goes on, so whatever still holds the volume is not one. */
function hasOutlived(annotations: Record<string, string>): boolean {
  const pausedAt = Date.parse(annotations[PAUSED_AT_ANNOTATION] ?? '');
  return (
    !Number.isFinite(pausedAt) || Date.now() - pausedAt > PAUSE_LEASE_TTL_MS
  );
}

/** What has no files cannot break them: past the last moment said it starts, whatever is left of it. */
function mayRunBeside(live: any): boolean {
  const marks = live.metadata.annotations;
  const until = Date.parse(marks[PAUSED_UNTIL_ANNOTATION] ?? '');
  const hasFiles = claimsOf(live.spec?.template?.spec).length > 0;
  return hasOutlived(marks) || (!hasFiles && until <= Date.now());
}

/**
 * Whether a pause no longer has a copy that could still be using it. Another
 * copy of the API may be in the middle of a volume copy: its pauses stay until
 * it ends them, dies, or overstays the TTL.
 */
export function pauseIsReleasable(
  annotations: Record<string, string>,
  which: PauseSweep,
): boolean {
  if (hasOutlived(annotations)) return true;
  const until = Date.parse(annotations[PAUSED_UNTIL_ANNOTATION] ?? '');
  if (until <= Date.now()) return true;
  const owner = annotations[PAUSED_BY_ANNOTATION];
  if (which.mode === 'mine') return owner === API_INSTANCE_ID;
  if (which.mode === 'orphaned') return !owner || !which.alive.has(owner);
  return false;
}
