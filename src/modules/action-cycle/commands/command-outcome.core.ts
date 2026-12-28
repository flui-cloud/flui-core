import type { CommandArguments } from './command.core';
import type { OutcomeWatchName } from './outcome-watches.service';
import type { WorkloadState } from './workload-watch';

export const OUTCOME_KIND = {
  /** The change is complete when the route answers. */
  RETURNED: 'returned',
  /** A setting is kept, and Flui applies it by itself later. */
  SAVED: 'saved',
  /** The route starts an operation; its end is the outcome. */
  OPERATION: 'operation',
  RESTART: 'restart',
  START: 'start',
  STOP: 'stop',
  REPLICAS: 'replicas',
  AUTOSCALING: 'autoscaling',
  RESOURCES: 'resources',
  MIGRATION: 'migration',
} as const;

export type OutcomeKind = (typeof OUTCOME_KIND)[keyof typeof OUTCOME_KIND];

export interface OutcomeAnswer {
  state: 'succeeded' | 'failed' | 'uncertain';
  /** One plain sentence for the person: what was found. */
  says: string;
  /** For a machine, on anything but a success. */
  reason?: string;
}

/**
 * How Flui knows that an approved change is over, and how it went. Declared by
 * the route, because only the route knows whether its answer is the end of the
 * work or its beginning.
 */
export type ActionOutcome =
  | OutcomeKind
  /** The answer itself can say it failed while the call succeeded. */
  | { read: (result: unknown, args?: CommandArguments) => OutcomeAnswer }
  /** The operation is one the route names, rather than one it starts. */
  | {
      operation: (
        result: unknown,
        args?: CommandArguments,
      ) => string | undefined;
    }
  /** Work that goes on after the answer, and that no single operation covers. Looked at even when one was started. */
  | { watch: OutcomeWatchName };

export type WorkloadKind =
  | 'restart'
  | 'start'
  | 'stop'
  | 'replicas'
  | 'autoscaling'
  | 'resources';

const WORKLOAD: ReadonlySet<unknown> = new Set([
  OUTCOME_KIND.RESTART,
  OUTCOME_KIND.START,
  OUTCOME_KIND.STOP,
  OUTCOME_KIND.REPLICAS,
  OUTCOME_KIND.AUTOSCALING,
  OUTCOME_KIND.RESOURCES,
]);

export function watchesWorkload(
  outcome: ActionOutcome | undefined,
): outcome is WorkloadKind {
  return WORKLOAD.has(outcome);
}

export type Seen =
  | { state: 'waiting'; observed: Record<string, unknown>; says: string }
  | { state: 'done'; observed: Record<string, unknown>; says: string };

const copies = (n: number): string => `${n} cop${n === 1 ? 'y' : 'ies'}`;

/** Whether what was asked is what is running now. */
export function seenIn(
  kind: OutcomeKind,
  body: unknown,
  now: WorkloadState,
): Seen {
  const observed = {
    desired: now.desired,
    ready: now.ready,
    updated: now.updated,
    ...(now.autoscaling ? { autoscaling: now.autoscaling } : {}),
  };
  const done = (says: string): Seen => ({ state: 'done', observed, says });
  const waiting = (says: string): Seen => ({
    state: 'waiting',
    observed,
    says,
  });
  const ready = `${now.ready} of ${copies(now.desired)} ready`;
  const allReady =
    now.settled &&
    now.outdated === 0 &&
    now.updated >= now.desired &&
    now.ready >= now.desired;
  const asked = (body ?? {}) as {
    replicas?: unknown;
    enabled?: unknown;
    min?: unknown;
    max?: unknown;
  };

  switch (kind) {
    case OUTCOME_KIND.STOP:
      return now.settled && now.desired === 0 && now.ready === 0
        ? done('Stopped: no copy is running.')
        : waiting(`${copies(now.ready)} still running.`);
    case OUTCOME_KIND.RESTART:
      return allReady && now.desired > 0
        ? done(`Restarted: ${ready}.`)
        : waiting(`Restarting: ${ready}.`);
    case OUTCOME_KIND.START:
      return allReady && now.desired > 0
        ? done(`Running: ${ready}.`)
        : waiting(`Starting: ${ready}.`);
    case OUTCOME_KIND.RESOURCES:
      if (now.settled && now.desired === 0) {
        return done('Saved. It runs with the new amounts when it starts.');
      }
      return allReady
        ? done(`Running with the new amounts: ${ready}.`)
        : waiting(`Moving to the new amounts: ${ready}.`);
    case OUTCOME_KIND.REPLICAS: {
      const wanted = Number(asked.replicas);
      if (now.settled && now.desired !== wanted) {
        return waiting(
          `${copies(wanted)} asked for, ${now.desired} wanted by the cluster.`,
        );
      }
      return allReady
        ? done(`${ready}.`)
        : waiting(`Changing the number of copies: ${ready}.`);
    }
    case OUTCOME_KIND.AUTOSCALING: {
      const scaler = now.autoscaling;
      if (asked.enabled === false) {
        return scaler?.running === false
          ? done('Autoscaling is off.')
          : waiting('Autoscaling is still running.');
      }
      const same =
        scaler?.running === true &&
        (asked.min === undefined || scaler.min === Number(asked.min)) &&
        (asked.max === undefined || scaler.max === Number(asked.max));
      return same
        ? done(`Autoscaling runs between ${scaler.min} and ${scaler.max}.`)
        : waiting('Autoscaling is not in place yet.');
    }
    default:
      return waiting('Checking the result.');
  }
}

/**
 * Whether the effect of a command whose answer was lost can be told from what
 * is there now. `undefined` means it cannot, and then nobody should guess.
 */
export function tookEffect(
  kind: OutcomeKind,
  commandId: string,
  body: unknown,
  now: WorkloadState,
): boolean | undefined {
  switch (kind) {
    case OUTCOME_KIND.RESTART:
      return now.restartedBy === commandId;
    case OUTCOME_KIND.STOP:
      return now.desired === 0;
    case OUTCOME_KIND.START:
      return now.desired > 0;
    case OUTCOME_KIND.REPLICAS:
      return (
        now.desired ===
        Number((body as { replicas?: unknown } | null)?.replicas)
      );
    case OUTCOME_KIND.AUTOSCALING:
      if (now.autoscaling?.running === null) return undefined;
      return seenIn(kind, body, now).state === 'done';
    default:
      return undefined;
  }
}

/** How long a change may take to show before it is called failed. */
export const OBSERVE_FOR_MS = 15 * 60_000;
