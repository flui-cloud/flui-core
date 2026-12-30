import {
  INSTANCE_STATES,
  StackInstanceState as S,
  WANTED_STATES,
  canMove,
  isWanted,
  statesBefore,
} from './stack-instance-state.core';

describe('the states of a temporary instance', () => {
  it('goes from the request to ready, and back to work for another version', () => {
    expect(canMove(S.REQUESTED, S.PREPARING)).toBe(true);
    expect(canMove(S.PREPARING, S.READY)).toBe(true);
    expect(canMove(S.READY, S.PREPARING)).toBe(true);
    expect(canMove(S.REQUESTED, S.READY)).toBe(false);
  });

  it('can be removed from every state somebody still wants it in', () => {
    expect(WANTED_STATES).toEqual([
      S.REQUESTED,
      S.PREPARING,
      S.READY,
      S.ASLEEP,
      S.FAILED,
      S.NEEDS_CHECK,
    ]);
    for (const state of WANTED_STATES) {
      expect(canMove(state, S.REMOVING)).toBe(true);
    }
  });

  it('falls asleep only when it is ready, and wakes through the same work as any other', () => {
    expect(statesBefore(S.ASLEEP)).toEqual([S.PREPARING, S.READY]);
    expect(canMove(S.ASLEEP, S.PREPARING)).toBe(true);
    expect(canMove(S.ASLEEP, S.READY)).toBe(false);
    expect(canMove(S.ASLEEP, S.FAILED)).toBe(false);
  });

  it('never comes back once its removal was asked for', () => {
    const reachable = new Set<S>([S.REMOVING]);
    for (const from of reachable) {
      for (const to of INSTANCE_STATES)
        if (canMove(from, to)) reachable.add(to);
    }
    expect([...reachable].filter(isWanted)).toEqual([]);
  });

  it('is only closed by a removal, abandoned or not', () => {
    expect(statesBefore(S.REMOVED)).toEqual([S.REMOVING, S.ABANDONED]);
    expect(statesBefore(S.ABANDONED)).toEqual([S.REMOVAL_BLOCKED]);
    expect(INSTANCE_STATES.some((to) => canMove(S.REMOVED, to))).toBe(false);
  });
});
