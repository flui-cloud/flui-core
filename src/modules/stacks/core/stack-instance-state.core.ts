export enum StackInstanceState {
  /** Recorded, and nothing exists for it yet. */
  REQUESTED = 'requested',
  /** Being built, or being brought to another version. */
  PREPARING = 'preparing',
  READY = 'ready',
  /** Nothing of it runs, and its data and addresses stay. A visit or a request starts it again. */
  ASLEEP = 'asleep',
  FAILED = 'failed',
  /** It runs, but Flui cannot vouch for what is in it. */
  NEEDS_CHECK = 'needs_check',
  REMOVING = 'removing',
  /** Something of it does not go away; see `remains`. */
  REMOVAL_BLOCKED = 'removal_blocked',
  /** Nobody waits for it any more, and what is left still takes room. */
  ABANDONED = 'abandoned',
  /** Confirmed gone. The row stays as history. */
  REMOVED = 'removed',
}

const S = StackInstanceState;

/** Once an instance is on its way out nothing brings it back. */
const NEXT: Record<StackInstanceState, readonly StackInstanceState[]> = {
  [S.REQUESTED]: [S.PREPARING, S.FAILED, S.REMOVING],
  // Back to sleep when it could not be woken.
  [S.PREPARING]: [S.READY, S.ASLEEP, S.FAILED, S.NEEDS_CHECK, S.REMOVING],
  [S.READY]: [S.PREPARING, S.ASLEEP, S.NEEDS_CHECK, S.REMOVING],
  [S.ASLEEP]: [S.PREPARING, S.REMOVING],
  [S.FAILED]: [S.PREPARING, S.REMOVING],
  [S.NEEDS_CHECK]: [S.PREPARING, S.REMOVING],
  [S.REMOVING]: [S.REMOVAL_BLOCKED, S.REMOVED],
  [S.REMOVAL_BLOCKED]: [S.REMOVING, S.ABANDONED],
  [S.ABANDONED]: [S.REMOVED],
  [S.REMOVED]: [],
};

export const INSTANCE_STATES = Object.values(StackInstanceState);

export function canMove(
  from: StackInstanceState,
  to: StackInstanceState,
): boolean {
  return NEXT[from].includes(to);
}

/** The states a write to `to` may find: what its condition is made of. */
export function statesBefore(to: StackInstanceState): StackInstanceState[] {
  return INSTANCE_STATES.filter((from) => canMove(from, to));
}

/** The states of an instance somebody still wants. Only these take applications in. */
export const WANTED_STATES: StackInstanceState[] = statesBefore(
  S.REMOVING,
).filter((state) => state !== S.REMOVAL_BLOCKED);

export function isWanted(state: StackInstanceState): boolean {
  return WANTED_STATES.includes(state);
}
