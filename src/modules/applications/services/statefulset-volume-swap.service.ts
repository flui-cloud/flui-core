import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { PAUSED_LABEL } from '../../infrastructure/shared/utils/volume-pause-marks';
import { dropFinishedDataJobs } from '../utils/finished-data-jobs';
import {
  type SwapEnd,
  howItEnded,
  stoppedForIt,
  whyItFailed,
} from './volume-swap-words.core';

const PVC = { apiVersion: 'v1', kind: 'PersistentVolumeClaim' } as const;
const PV = { apiVersion: 'v1', kind: 'PersistentVolume' } as const;
const STS = { apiVersion: 'apps/v1', kind: 'StatefulSet' } as const;
export const PREVIOUS_VOLUME_LABEL = 'flui.cloud/previous-volume';
/** The swap failed, and the database was left with the restored data all the same. */
export const RESTORED_DATA_IN_USE_CODE = 'RESTORED_DATA_IN_USE';
/** The swap failed, and the database is without its volume, or nobody knows whether it is. */
export const VOLUME_SWAP_UNFINISHED_CODE = 'VOLUME_SWAP_UNFINISHED';

const POLL_MS = 2_000;
const WAIT_MS = 3 * 60 * 1000;
/** For what the database stays stopped meanwhile. */
const RETRY_MS = 60 * 1000;

const STILL_HELD =
  'A copy of its data still has the volume: it is being taken, or Flui has yet to read how it ended.';

export interface StatefulSetSwapInput {
  kubeconfig: string;
  namespace: string;
  statefulSet: string;
  /** The volume claim template's name — the application's volume name. */
  volumeName: string;
  /** The restored claim whose volume the database is to use. */
  restoredClaim: string;
  appId: string;
  now?: Date;
}

export interface StatefulSetSwapResult {
  /** The claim the database uses — its name never changes. */
  claim: string;
  /** Where the data it used before is kept, until someone deletes it. */
  previousClaim: string;
}

/**
 * A StatefulSet cannot be pointed at another claim: its claims are named after
 * the template and the ordinal, and the template is immutable. So the swap
 * moves the volumes instead of the pointer. The restored volume is bound to the
 * claim the database already uses, and the volume it used until now is kept
 * under a claim of its own, labelled as the previous one — nothing is copied
 * and nothing is lost if a step fails half way.
 */
@Injectable()
export class StatefulSetVolumeSwapService {
  private readonly logger = new Logger(StatefulSetVolumeSwapService.name);

  constructor(private readonly k8s: KubernetesService) {}

  async swap(input: StatefulSetSwapInput): Promise<StatefulSetSwapResult> {
    const { kubeconfig, namespace, statefulSet } = input;
    const sts = await this.read(kubeconfig, STS, statefulSet, namespace);
    if (!sts) {
      throw new BadRequestException(`${statefulSet} does not exist`);
    }
    // How many run is not what it says now, and starting it would end the pause.
    if (sts.metadata?.labels?.[PAUSED_LABEL]) {
      throw new ConflictException(
        'The database is stopped while a copy of its data is taken. Try again once it is over.',
      );
    }
    const templates: any[] = sts.spec?.volumeClaimTemplates ?? [];
    const volumeName = templateNameOf(
      input.volumeName,
      statefulSet,
      templates.map((t) => t?.metadata?.name),
    );
    if (!templates.some((t) => t?.metadata?.name === volumeName)) {
      const quoted = (t: any) => `"${t?.metadata?.name}"`;
      const existing = templates.map(quoted).join(', ') || 'none';
      throw new BadRequestException(
        `The database has no volume named "${input.volumeName}"; it has ${existing}.`,
      );
    }
    const replicas: number = sts.spec?.replicas ?? 1;
    if (replicas > 1) {
      throw new BadRequestException(
        'A copy can replace the data of a database with one instance only; this one runs several.',
      );
    }

    const claim = `${volumeName}-${statefulSet}-0`;
    const current = await this.read(kubeconfig, PVC, claim, namespace);
    const restored = await this.read(
      kubeconfig,
      PVC,
      input.restoredClaim,
      namespace,
    );
    if (!current?.spec?.volumeName) {
      throw new BadRequestException(
        `The database's volume ${claim} is not bound`,
      );
    }
    if (!restored?.spec?.volumeName || restored.status?.phase !== 'Bound') {
      throw new BadRequestException(
        `The restored volume ${input.restoredClaim} is not ready`,
      );
    }
    const claims = [claim, input.restoredClaim];
    if (await this.isHeld(claims, namespace, kubeconfig)) {
      throw new ConflictException(`${STILL_HELD} Try again later.`);
    }
    const currentPv = current.spec.volumeName as string;
    const restoredPv = restored.spec.volumeName as string;
    const reclaim = {
      [currentPv]: (await this.read(kubeconfig, PV, currentPv))?.spec
        ?.persistentVolumeReclaimPolicy,
      [restoredPv]: (await this.read(kubeconfig, PV, restoredPv))?.spec
        ?.persistentVolumeReclaimPolicy,
    };

    const stamp = (input.now ?? new Date())
      .toISOString()
      .replaceAll(/[-:T]/g, '')
      .slice(0, 14);
    const suffix = `-previous-${stamp}`;
    const previousClaim = `${claim.slice(0, 63 - suffix.length)}${suffix}`;

    let failure: Error | null = null;
    let isHeld = false;
    let isDropping = false;
    let isDropped = false;
    try {
      await this.k8s.scaleWorkload(
        kubeconfig,
        'StatefulSet',
        namespace,
        statefulSet,
        0,
      );
      await this.waitGone(
        { apiVersion: 'v1', kind: 'Pod' },
        `${statefulSet}-0`,
        namespace,
        kubeconfig,
      );
      // One may have begun while the database was stopping.
      isHeld = await this.isHeld(claims, namespace, kubeconfig);
      if (isHeld) throw new Error(STILL_HELD);

      // Keep both volumes whatever happens to their claims from here on.
      await this.setReclaim(currentPv, 'Retain', kubeconfig);
      await this.setReclaim(restoredPv, 'Retain', kubeconfig);

      isDropping = true;
      await this.k8s.deleteResource(
        kubeconfig,
        'PersistentVolumeClaim',
        claim,
        namespace,
      );
      isDropped = true;
      await this.k8s.deleteResource(
        kubeconfig,
        'PersistentVolumeClaim',
        input.restoredClaim,
        namespace,
      );
      await this.waitGone(PVC, claim, namespace, kubeconfig);
      await this.waitGone(PVC, input.restoredClaim, namespace, kubeconfig);

      await this.release(restoredPv, { namespace, name: claim }, kubeconfig);
      await this.release(
        currentPv,
        { namespace, name: previousClaim },
        kubeconfig,
      );

      await this.k8s.createObject(
        kubeconfig,
        this.claimFor(current, claim, restoredPv, current.metadata?.labels),
      );
      const notKept = await this.insist(async () => {
        const kept = await this.read(kubeconfig, PVC, previousClaim, namespace);
        if (isOn(kept, currentPv)) return;
        if (kept) throw new Error(`${previousClaim} is there already`);
        await this.k8s.createObject(
          kubeconfig,
          this.claimFor(current, previousClaim, currentPv, {
            ...current.metadata?.labels,
            'flui-app-id': input.appId,
            [PREVIOUS_VOLUME_LABEL]: 'true',
          }),
        );
      }, RETRY_MS);
      if (notKept) throw notKept;
      await this.waitBound(claim, namespace, kubeconfig);
      await this.waitBound(previousClaim, namespace, kubeconfig);
    } catch (err) {
      failure = err as Error;
    }

    let holds: SwapEnd['holds'] = failure ? 'own' : 'restored';
    if (failure && isDropping) {
      holds = await this.putBack(
        input,
        claim,
        { currentPv, restoredPv },
        kubeconfig,
      );
      if (holds === 'unseen' && isDropped) holds = 'lost';
    }
    const ran = replicas > 0;
    const scale = (to: number) =>
      this.insist(
        () =>
          this.k8s.scaleWorkload(
            kubeconfig,
            'StatefulSet',
            namespace,
            statefulSet,
            to,
          ),
        WAIT_MS,
      );
    let told = false;
    // Whoever started it meanwhile had it run on a new claim, with nothing in it.
    if (holds === 'lost') told = !(await scale(0));
    else if (holds !== 'unseen') told = !ran || !(await scale(replicas));

    // Deleting a claim frees its volume again, as it did before the swap.
    for (const pv of [restoredPv, currentPv]) {
      await this.freeWithItsClaim(pv, reclaim[pv] ?? 'Delete', kubeconfig);
    }

    if (failure || !told) {
      const seen = (name: string) =>
        this.read(kubeconfig, PVC, name, namespace).catch(() => undefined);
      const [on, previous, left] = await Promise.all(
        [claim, previousClaim, input.restoredClaim].map(seen),
      );
      const end: SwapEnd = {
        why: failure && whyItFailed(failure),
        holds,
        ran,
        told,
        isBound: on === undefined ? undefined : on?.status?.phase === 'Bound',
        ownVolume: currentPv,
        restoredVolume: restoredPv,
        previous:
          previous === undefined || isOn(previous, currentPv)
            ? previous && previousClaim
            : null,
        isRestoredListed:
          left === undefined ? undefined : isOn(left, restoredPv),
      };
      if (isHeld) {
        throw new ConflictException(
          `${STILL_HELD}${stoppedForIt(end)} Try again later.`,
        );
      }
      const message = howItEnded(end);
      this.logger.error(
        `[sts-swap] ${namespace}/${statefulSet}: ${message}`,
        failure?.stack,
      );
      if (holds === 'own') throw new BadRequestException(message);
      const code =
        holds === 'restored'
          ? RESTORED_DATA_IN_USE_CODE
          : VOLUME_SWAP_UNFINISHED_CODE;
      throw new BadRequestException({ code, message });
    }

    this.logger.log(
      `[sts-swap] ${namespace}/${claim} now holds the restored data (${restoredPv}); the previous data is kept as ${previousClaim} (${currentPv})`,
    );
    return { claim, previousClaim };
  }

  /** The volume would not go while a job has it, and the database would not start again on it. */
  private isHeld(
    claims: string[],
    namespace: string,
    kubeconfig: string,
  ): Promise<boolean> {
    return dropFinishedDataJobs(this.k8s, kubeconfig, namespace, claims);
  }

  /** A volume that is on no claim is kept: nothing else says that its data is there. */
  private async freeWithItsClaim(
    pv: string,
    policy: string,
    kubeconfig: string,
  ): Promise<void> {
    try {
      const ref = (await this.read(kubeconfig, PV, pv))?.spec?.claimRef;
      if (!ref?.name) return;
      const claimed = () =>
        this.read(kubeconfig, PVC, ref.name, ref.namespace).then((c) =>
          isOn(c, pv) ? c : null,
        );
      if (!(await claimed())) return;
      await this.poll(
        async () => (await claimed())?.status?.phase === 'Bound',
        `${ref.name} did not bind`,
        RETRY_MS,
      );
      await this.setReclaim(pv, policy, kubeconfig);
    } catch (err) {
      this.logger.warn(
        `[sts-swap] ${pv} will be kept when its claim is deleted: ${(err as Error).message}`,
      );
    }
  }

  /**
   * After a failure: which data the database's own claim holds, once it may be
   * scaled back up. One that is gone, or being deleted, is made again on its
   * own data; one that has the restored data already stays.
   */
  private async putBack(
    input: StatefulSetSwapInput,
    claim: string,
    { currentPv, restoredPv }: { currentPv: string; restoredPv: string },
    kubeconfig: string,
  ): Promise<SwapEnd['holds']> {
    const { namespace } = input;
    let why = 'it is still being deleted';
    let holds = 'unseen' as SwapEnd['holds'];
    const isSettled = async () => {
      const existing = await this.read(kubeconfig, PVC, claim, namespace);
      holds = 'lost';
      if (existing) {
        if (existing.metadata?.deletionTimestamp) return false;
        const pv = existing.spec?.volumeName;
        if (pv === currentPv) holds = 'own';
        else if (pv && pv === restoredPv) holds = 'restored';
        else why = `it is on ${pv ?? 'no volume'}`;
        return true;
      }
      await this.release(currentPv, { namespace, name: claim }, kubeconfig);
      const pv = await this.read(kubeconfig, PV, currentPv);
      await this.k8s.createObject(kubeconfig, {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: { name: claim, namespace },
        spec: {
          accessModes: ['ReadWriteOnce'],
          volumeName: currentPv,
          storageClassName: pv?.spec?.storageClassName,
          resources: {
            requests: {
              storage: pv?.spec?.capacity?.storage ?? '1Gi',
            },
          },
        },
      });
      this.logger.warn(
        `[sts-swap] ${claim} put back on its own volume ${currentPv}`,
      );
      holds = 'own';
      return true;
    };
    await this.poll(
      () =>
        isSettled().catch((err: Error) => {
          why = err.message;
          return false;
        }),
      claim,
    ).catch(() => undefined);
    if (holds === 'lost' || holds === 'unseen') {
      this.logger.error(
        `[sts-swap] could not put ${claim} back on ${currentPv}: ${why}`,
      );
    }
    return holds;
  }

  private claimFor(
    template: any,
    name: string,
    volumeName: string,
    labels?: Record<string, string>,
  ): Record<string, unknown> {
    return {
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name,
        namespace: template.metadata.namespace,
        ...(labels ? { labels } : {}),
      },
      spec: {
        accessModes: template.spec?.accessModes ?? ['ReadWriteOnce'],
        storageClassName: template.spec?.storageClassName,
        resources: template.spec?.resources,
        volumeName,
      },
    };
  }

  private async setReclaim(pv: string, policy: string, kubeconfig: string) {
    await this.k8s.mergePatchObject(kubeconfig, {
      ...PV,
      metadata: { name: pv },
      spec: { persistentVolumeReclaimPolicy: policy },
    });
  }

  /**
   * A released volume keeps the claim it had. It is handed to the claim it is
   * meant for by name, not opened to any: between release and binding, a
   * pending claim of the same class and size anywhere on the cluster would
   * otherwise be free to take it.
   */
  private async release(
    pv: string,
    to: { namespace: string; name: string },
    kubeconfig: string,
  ) {
    await this.k8s.mergePatchObject(kubeconfig, {
      ...PV,
      metadata: { name: pv },
      spec: {
        claimRef: {
          apiVersion: 'v1',
          kind: 'PersistentVolumeClaim',
          namespace: to.namespace,
          name: to.name,
          uid: null,
          resourceVersion: null,
        },
      },
    });
  }

  private read(
    kubeconfig: string,
    type: { apiVersion: string; kind: string },
    name: string,
    namespace?: string,
  ): Promise<any> {
    return this.k8s.readObject(
      kubeconfig,
      type.apiVersion,
      type.kind,
      name,
      namespace,
    );
  }

  private async waitGone(
    type: { apiVersion: string; kind: string },
    name: string,
    namespace: string,
    kubeconfig: string,
  ) {
    await this.poll(
      async () => !(await this.read(kubeconfig, type, name, namespace)),
      `${type.kind} ${name} is still there`,
    );
  }

  private async waitBound(name: string, namespace: string, kubeconfig: string) {
    await this.poll(
      async () =>
        (await this.read(kubeconfig, PVC, name, namespace))?.status?.phase ===
        'Bound',
      `${name} did not bind`,
    );
  }

  /** Again and again until it is done, within a time. The last error when it never was. */
  private async insist(
    work: () => Promise<void>,
    withinMs: number,
  ): Promise<Error | null> {
    let last: Error;
    return this.poll(
      () =>
        work().then(
          () => true,
          (err: Error) => {
            last = err;
            return false;
          },
        ),
      '',
      withinMs,
    ).then(
      () => null,
      () => last,
    );
  }

  private async poll(
    done: () => Promise<boolean>,
    timeoutMessage: string,
    withinMs = WAIT_MS,
  ) {
    const deadline = Date.now() + withinMs;
    while (!(await done())) {
      if (Date.now() > deadline) throw new Error(timeoutMessage);
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }
}

/** Whether a claim has that volume, and is there to stay. */
const isOn = (claim: any, pv: string): boolean =>
  !!claim &&
  !claim.metadata?.deletionTimestamp &&
  claim.spec?.volumeName === pv;

/** A volume named as the database's claim (`data-pg-0`) or as its template (`data`). */
export function templateNameOf(
  name: string,
  statefulSet: string,
  templates: string[],
): string {
  if (templates.includes(name)) return name;
  const suffix = `-${statefulSet}-0`;
  const stripped = name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
  return templates.includes(stripped) ? stripped : name;
}
