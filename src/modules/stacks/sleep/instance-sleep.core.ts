import type { V1Pod } from '@kubernetes/client-node';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { inOrder, needsOf } from '../core/copy-settle.core';
import { StackInstanceState } from '../core/stack-instance-state.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import type { WokenForBackup } from '../last-backup/last-backup.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';

/** On an instance that sleeps, or is being woken. */
export interface InstanceSleep {
  since: string;
  by: 'person' | 'idle';
  /** How many copies each application ran, by its id. One that ran none is not here, and stays stopped. */
  copies: Record<string, number>;
  /** Nothing of it runs any more. */
  down?: true;
  /** When it was woken last and could not come up. */
  gaveUpAt?: string;
  /** Flui woke it to back it up before it removes it. */
  forLastBackup?: WokenForBackup;
}

type Sleeping = Pick<StackInstanceEntity, 'state' | 'asleep'>;

const REST_MS = 15 * 60_000;

/** It was woken and could not come up: only a person who asks for it by name tries again so soon. */
export const failedToWake = ({
  asleep,
}: Pick<StackInstanceEntity, 'asleep'>): boolean =>
  !!asleep?.gaveUpAt && Date.now() - Date.parse(asleep.gaveUpAt) < REST_MS;

export const isWaking = ({ state, asleep }: Sleeping): boolean =>
  !!asleep && state === StackInstanceState.PREPARING;

/** Something has still to be stopped, or started again. */
export const hasSleepWork = (instance: Sleeping): boolean =>
  isWaking(instance) ||
  (instance.state === StackInstanceState.ASLEEP && !instance.asleep?.down);

/** A visit moves `activeAt`; becoming ready, a new end and anything else asked of it move `updatedAt`. */
export const lastUsed = ({
  activeAt,
  updatedAt,
}: Pick<StackInstanceEntity, 'activeAt' | 'updatedAt'>): Date =>
  activeAt && activeAt > updatedAt ? activeAt : updatedAt;

/** When it falls asleep by itself; null when it does not. Without an address nobody can visit it, and without a sign-in nobody is seen doing it, so nothing says it is unused. */
export function fallsAsleepAt(
  instance: Pick<
    StackInstanceEntity,
    'state' | 'addresses' | 'activeAt' | 'updatedAt' | 'settings'
  >,
  afterHours: number | null,
): Date | null {
  if (!afterHours || instance.state !== StackInstanceState.READY) return null;
  if (!Object.keys(instance.addresses ?? {}).length) return null;
  if (instance.settings?.signIn === false) return null;
  return new Date(lastUsed(instance).getTime() + afterHours * 3_600_000);
}

/** An application of the instance, after everything it needs. */
export interface Link {
  app: ApplicationEntity;
  needs: string[];
}

/** One added since it was made is in no snapshot: it may need any of the others. */
export function chainOf(
  { components }: StackSnapshot,
  applications: ApplicationEntity[],
): Link[] {
  const rowOf = new Map(
    components.map((c) => [
      c.applicationId,
      applications.find((a) => a.componentName === c.name),
    ]),
  );
  const known = inOrder({
    components: components.map((source) => ({ source })),
  })
    .map(({ source }) => ({
      app: rowOf.get(source.applicationId),
      needs: needsOf({ source }).flatMap((id) => rowOf.get(id)?.id ?? []),
    }))
    .filter((link): link is Link => !!link.app);
  const ids = known.map(({ app }) => app.id);
  const added = applications
    .filter((app) => !ids.includes(app.id))
    .map((app) => ({ app, needs: ids }));
  return [...known, ...added];
}

const APP_ID_LABEL = 'flui-app-id';

export const isOver = ({ status }: V1Pod): boolean =>
  status?.phase === 'Succeeded' || status?.phase === 'Failed';
const isRun = ({ metadata }: V1Pod): boolean =>
  !!metadata?.ownerReferences?.some((o) => o.kind === 'Job');

/** Those of an application, the runs of its scheduled jobs included, that are not over. */
export const podsOf = (pods: V1Pod[], appId: string): V1Pod[] =>
  pods.filter(
    (pod) => pod.metadata?.labels?.[APP_ID_LABEL] === appId && !isOver(pod),
  );

/** A scheduled job, or a step, that is running now. */
export const runsWork = (pods: V1Pod[]): boolean =>
  pods.some((pod) => isRun(pod) && !isOver(pod));

const says = (pod: V1Pod, type: string, status: string): boolean =>
  !!pod.status?.conditions?.some((c) => c.type === type && c.status === status);

/** Since when the oldest of its copies is there; null when there is none. */
export function startedAt(pods: V1Pod[], appId: string): number | null {
  const at = podsOf(pods, appId).flatMap((pod) =>
    pod.metadata?.creationTimestamp
      ? [new Date(pod.metadata.creationTimestamp).getTime()]
      : [],
  );
  return at.length ? Math.min(...at) : null;
}

/** One of its copies runs and was not told to stop. */
export const isUp = (pods: V1Pod[], appId: string): boolean =>
  podsOf(pods, appId).some(
    (pod) => !isRun(pod) && !pod.metadata?.deletionTimestamp,
  );

export type Standing = 'ready' | 'starting' | 'no_room';

export function standingOf(pods: V1Pod[], appId: string): Standing {
  const own = podsOf(pods, appId).filter(
    (pod) => !isRun(pod) && !pod.metadata?.deletionTimestamp,
  );
  if (own.some((pod) => says(pod, 'Ready', 'True'))) return 'ready';
  return own.length && own.every((pod) => says(pod, 'PodScheduled', 'False'))
    ? 'no_room'
    : 'starting';
}
