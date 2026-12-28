import {
  LEAVING_STATES,
  STUCK_AFTER_MS,
  instanceTitle,
  isStuck,
  nextTryAt,
  sinceFirstSeen,
} from './instance-removal.core';
import { StackInstanceState as S } from './stack-instance-state.core';

const NOW = new Date('2026-12-26T12:00:00Z');
const before = (ms: number) => new Date(NOW.getTime() - ms);
const volume = { kind: 'volume', name: 'data' };

describe('what is left of an instance', () => {
  it('covers every state between wanted and gone', () => {
    expect(LEAVING_STATES).toEqual([
      S.REMOVING,
      S.REMOVAL_BLOCKED,
      S.ABANDONED,
    ]);
  });

  it('keeps the moment a thing was first found, and lists it once', () => {
    const since = before(5000).toISOString();
    expect(
      sinceFirstSeen(
        [{ ...volume, since }],
        [volume, volume, { kind: 'space', name: 'i-x' }],
        NOW,
      ),
    ).toEqual([
      { ...volume, since },
      { kind: 'space', name: 'i-x', since: NOW.toISOString() },
    ]);
  });

  it('is stuck after a while, or at once when it is not known to be its own', () => {
    const seen = (ms: number) => [
      { ...volume, since: before(ms).toISOString() },
    ];
    expect(isStuck(seen(STUCK_AFTER_MS - 1), NOW)).toBe(false);
    expect(isStuck(seen(STUCK_AFTER_MS), NOW)).toBe(true);
    expect(isStuck([{ ...volume, notOurs: true }], NOW)).toBe(true);
    expect(isStuck([], NOW)).toBe(false);
  });
});

describe('when a removal is tried again', () => {
  const wait = (state: S, sinceMs: number, cleaningMs = sinceMs) =>
    nextTryAt({
      state,
      remains: [{ ...volume, since: before(sinceMs).toISOString() }],
      cleaningSince: before(cleaningMs),
      updatedAt: NOW,
    }).getTime() - NOW.getTime();
  const MIN = 60_000;

  it('waits longer the longer it has been waiting, up to a limit', () => {
    expect(wait(S.REMOVING, 1000)).toBe(5000);
    expect(wait(S.REMOVING, 8 * MIN)).toBe(MIN);
    expect(wait(S.REMOVING, 600 * MIN)).toBe(5 * MIN);
    expect(wait(S.REMOVAL_BLOCKED, 480 * MIN)).toBe(60 * MIN);
    expect(wait(S.ABANDONED, 90_000 * MIN)).toBe(360 * MIN);
  });

  it('counts from the request when nothing is listed yet', () => {
    const at = nextTryAt({
      state: S.REMOVING,
      remains: [],
      cleaningSince: before(16 * MIN),
      updatedAt: NOW,
    });
    expect(at.getTime() - NOW.getTime()).toBe(2 * MIN);
  });
});

it('is told apart by its code, with or without its stack', () => {
  expect(instanceTitle({ code: 'k3', stack: { name: 'Shop' } as never })).toBe(
    'Shop (k3)',
  );
  expect(instanceTitle({ code: 'k3' })).toBe('k3');
});
