import type {
  StackInstanceEntity,
  StackInstanceRemain,
} from '../entities/stack-instance.entity';
import { StackInstanceState, isWanted } from './stack-instance-state.core';

export const LEAVING_STATES: StackInstanceState[] = Object.values(
  StackInstanceState,
).filter((state) => !isWanted(state) && state !== StackInstanceState.REMOVED);

/** Most things go within seconds, a volume within minutes: past this, something holds it. */
export const STUCK_AFTER_MS = 10 * 60_000;

const SOONEST_MS = 5_000;
const LATEST_WHILE_REMOVING_MS = 5 * 60_000;
const LATEST_ONCE_STUCK_MS = 6 * 3_600_000;

export function leavesNow(state: StackInstanceState): boolean {
  return LEAVING_STATES.includes(state);
}

/** What still holds a removal back. The rest is only told. */
export function holding(remains: StackInstanceRemain[]): StackInstanceRemain[] {
  return remains.filter((r) => !r.outside);
}

/** Flui names an address after its application, whose name ends with the code. */
export function isNamedAfter(fqdn: string, code: string): boolean {
  return fqdn.split('.')[0].endsWith(`-${code}`);
}

const keyOf = (r: StackInstanceRemain) =>
  JSON.stringify([r.kind, r.name, r.where]);

/** Each thing keeps the moment it was first found left, for as long as it is there. */
export function sinceFirstSeen(
  before: StackInstanceRemain[],
  left: StackInstanceRemain[],
  now: Date,
): StackInstanceRemain[] {
  const known = new Map(before.map((r) => [keyOf(r), r.since]));
  const unique = new Map(left.map((r) => [keyOf(r), r]));
  return [...unique].map(([key, remain]) => ({
    ...remain,
    since: known.get(key) ?? now.toISOString(),
  }));
}

/** Something will not go by waiting: it has been there too long, or a person has to look. */
export function isStuck(remains: StackInstanceRemain[], now: Date): boolean {
  return holding(remains).some(
    (r) =>
      r.notOurs ||
      (!!r.since &&
        now.getTime() - new Date(r.since).getTime() >= STUCK_AFTER_MS),
  );
}

/**
 * When to look again: soon at first, then after an eighth of the time it has
 * been waited for. A server that is away is asked every few minutes, so the
 * removal goes on when it is back.
 */
export function nextTryAt({
  state,
  remains,
  cleaningSince,
  updatedAt,
}: Pick<
  StackInstanceEntity,
  'state' | 'remains' | 'cleaningSince' | 'updatedAt'
>): Date {
  const last = updatedAt.getTime();
  const held = holding(remains);
  const starts = held.map((r) => r.since && new Date(r.since).getTime());
  const from = Math.min(
    ...starts.filter((at): at is number => !!at),
    ...(held.length ? [] : [cleaningSince?.getTime() ?? last]),
    last,
  );
  const latest =
    state === StackInstanceState.REMOVING
      ? LATEST_WHILE_REMOVING_MS
      : LATEST_ONCE_STUCK_MS;
  const wait = Math.min(Math.max((last - from) / 8, SOONEST_MS), latest);
  return new Date(last + wait);
}

/** How a person tells one instance from another. */
export function instanceTitle(
  instance: Pick<StackInstanceEntity, 'code' | 'stack'>,
): string {
  return instance.stack
    ? `${instance.stack.name} (${instance.code})`
    : instance.code;
}
