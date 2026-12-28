import { FENCE_WAIT_NAME } from '../../applications/utils/fence-wait';
import { CannotGoOnError } from '../executor/executor-errors';
import { GIVE_UP_MS, isOver } from '../executor/pass';
import type { DataWork } from './data-work';
import type { InstanceData } from './instance-data.core';
import type { JobStatus } from './step-job.core';

export type Waiting = Pick<DataWork, 'data' | 'save'> & {
  held: Pick<DataWork['held'], 'generation'>;
};

/** Written now and then while something is waited for, which is looked at every few seconds. */
const NOTED_EVERY_MS = 60_000;
/** Nobody looked for this long: Flui was not running, and what it waits for may not have been able to go. */
const AWAY_MS = 3 * NOTED_EVERY_MS;

/** A run of a schedule may take this long to start. One that never did by then goes. */
export const STARTS_IN_MS = 2 * 60_000;

const MINUTES = GIVE_UP_MS / 60_000;

export const WHERE_SERVERS_ARE =
  'Check that this server answers, in "Nodes" on the page of its cluster.';

/** What each that is waited for has to be told of once it is too long. */
const TOO_LONG = {
  'its last jobs to go': `The last jobs on its data were not gone after ${MINUTES} minutes, and they may still write to it, so Flui did not go on.`,
  'the old data to be removed': `The data to be replaced was not all gone after ${MINUTES} minutes. Part of it may still be there.`,
  'the copied data to be removed': `The copied data was not all gone after ${MINUTES} minutes. Part of it may still be there.`,
  'what was saved before to be removed': `What was saved before was not all gone after ${MINUTES} minutes. Part of it may still be there.`,
} as const;

/**
 * Since when it is waited for. Recorded, so it lasts longer than the worker:
 * another request waits anew, and time nobody looked in does not count.
 */
export async function waitedSince(
  { data, held, save }: Waiting,
  what: string,
  isThere: boolean,
): Promise<string | undefined> {
  const { generation } = held;
  const now = Date.now();
  const known = data.waiting?.generation === generation ? data.waiting : null;
  const away = known ? now - new Date(known.lookedAt).getTime() : 0;
  const since: InstanceData['waiting']['since'] = {};
  for (const [key, at] of Object.entries(known?.since ?? {})) {
    if (key === what && !isThere) continue;
    since[key] =
      away > AWAY_MS
        ? new Date(new Date(at).getTime() + away).toISOString()
        : at;
  }
  if (isThere) since[what] ??= new Date(now).toISOString();
  const changed = isThere !== what in (known?.since ?? {});
  if (!changed && !(isThere && away >= NOTED_EVERY_MS)) return since[what];
  data.waiting = Object.keys(since).length
    ? { generation, since, lookedAt: new Date(now).toISOString() }
    : undefined;
  await save();
  return since[what];
}

/** `what` while it is there, null once it is gone. Throws when that takes too long: nothing is said to be gone that is not. */
export async function untilGone(
  w: Waiting,
  what: keyof typeof TOO_LONG,
  isThere: boolean,
): Promise<string | null> {
  if (isOver(await waitedSince(w, what, isThere))) {
    throw new CannotGoOnError(
      `${TOO_LONG[what]} Check that its servers answer, in "Nodes" on the page of its cluster. ${THEN_TRY_AGAIN}`,
    );
  }
  return isThere ? what : null;
}

interface Named {
  metadata?: {
    name?: string;
    uid?: string;
    resourceVersion?: string;
    labels?: Record<string, string>;
    deletionTimestamp?: Date;
  };
}

export interface ScheduledRun extends Named {
  status?: JobStatus;
}

export interface PodThere extends Named {
  spec?: { nodeName?: string };
  status?: {
    phase?: string;
    conditions?: Array<{ type: string; status: string }>;
    containerStatuses?: ContainerThere[];
    initContainerStatuses?: ContainerThere[];
  };
}

interface ContainerThere {
  name?: string;
  restartCount?: number;
  state?: {
    waiting?: { reason?: string };
    running?: unknown;
    terminated?: unknown;
  };
  lastState?: { terminated?: unknown };
}

export const THEN_TRY_AGAIN = 'Then try again, or remove this copy.';

/** An application still runs long after it was asked to stop. Its data is as it was. */
export class NotStoppedError extends CannotGoOnError {
  constructor(
    component: string,
    [pod]: PodThere[],
    [run]: ScheduledRun[],
    what = `It did not stop in ${MINUTES} minutes`,
  ) {
    super(
      `${what}, so Flui did not go on with the data it may still write to. ${whatIsThere(pod, run)} ${THEN_TRY_AGAIN}`,
      component,
    );
  }
}

/** Nothing of the application: something else has had its data open all that time. */
export const opened = (component: string, pod: PodThere): NotStoppedError =>
  new NotStoppedError(
    component,
    [pod],
    [],
    `Something else had its data open for ${MINUTES} minutes`,
  );

export const SCHEDULE = 'flui.cloud/scheduled-job';

function whatIsThere(pod: PodThere | undefined, run?: ScheduledRun): string {
  const { metadata } = pod ?? run ?? {};
  const schedule = metadata?.labels?.[SCHEDULE];
  const what = schedule
    ? `A run of its schedule "${schedule}" ("${metadata.name}")`
    : `"${metadata?.name}"`;
  const server = pod?.spec?.nodeName;
  const on = server ? ` on the server "${server}"` : '';
  if (metadata?.deletionTimestamp) {
    return `${what} is still closing${on}.${server ? ` ${WHERE_SERVERS_ARE}` : ''}`;
  }
  const isPending = pod?.status?.phase === 'Pending';
  if (isPending) {
    const [why, look] = whyPending(pod);
    return `${what} has not started${on}${why}, and it may still start. ${look}`;
  }
  return `${what} is still going${on}. ${schedule ? 'Wait for it to end.' : 'Look at its log.'}`;
}

/** One that never ran has no log: what keeps it, and where that is put right. */
function whyPending({ status }: PodThere): [why: string, look: string] {
  const waits = status?.containerStatuses?.find((c) => c.state?.waiting?.reason)
    ?.state.waiting.reason;
  if (/Image/.test(waits ?? '')) {
    return [
      ', because its image does not download',
      'Check that its image exists, and that Flui may still read where it is.',
    ];
  }
  const placed = status?.conditions?.find((c) => c.type === 'PodScheduled');
  return placed?.status === 'False'
    ? [
        ', because no server has room for it',
        'Free some room on the cluster, or add a server.',
      ]
    : [
        '',
        'Check that its image downloads, and that a server has room for it.',
      ];
}

/** Nothing of the application ever ran in it: what Flui itself has it wait for does not count. */
export const neverRan = ({ status }: PodThere): boolean =>
  status?.phase === 'Pending' &&
  [
    ...(status.containerStatuses ?? []),
    ...(status.initContainerStatuses ?? []).filter(
      (c) => c.name !== FENCE_WAIT_NAME,
    ),
  ].every(
    (c) =>
      !c.restartCount &&
      !c.state?.running &&
      !c.state?.terminated &&
      !c.lastState?.terminated,
  );
