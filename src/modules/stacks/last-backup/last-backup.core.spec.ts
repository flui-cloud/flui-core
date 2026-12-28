import { dumpLabel } from '../../backups/services/logical-dump.util';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { lastBackupView } from './last-backup-view';
import {
  LastBackupWanted,
  LastBackupWork,
  isLeftAsleep,
  mostBytesOf,
  nextTry,
  whyLastBackupWaits,
  workFor,
} from './last-backup.core';

const GIB = 1024 ** 3;
const asked = (at: string, more: object = {}) =>
  ({
    at,
    by: 'ann',
    stack: 'Shop',
    of: [{ applicationId: 'db', name: 'db', destination: 'Backups' }],
    ...more,
  }) as LastBackupWanted;
const RUN = { id: 'a', jobId: 'j', label: 'l', tries: 3 };
const work = (more: Partial<LastBackupWork> = {}): LastBackupWork => ({
  asked: '1',
  of: { db: { ...RUN, failed: 'No answer.' } },
  ...more,
});
const going = (lastBackup: object, state = S.REMOVING, asleep = null) =>
  ({ state, asleep, dataWanted: { lastBackup } }) as never;

it('goes on with the same request, and starts over on the same records with another', () => {
  const now = { id: 't', place: 'p', since: 's' };
  const before = work({ gaveUp: 'No.', of: { db: { ...RUN, now } } });
  expect(workFor(asked('1'), before)).toBe(before);
  expect(workFor(asked('2'), before)).toEqual({
    asked: '2',
    of: { db: { ...RUN, tries: 0, now, failed: expect.any(String) } },
  });
  expect(
    workFor(asked('2'), work({ of: { db: { ...RUN, bytes: 9 } } })),
  ).toEqual({
    asked: '2',
    of: {
      db: {
        id: expect.any(String),
        jobId: expect.any(String),
        label: expect.any(String),
        tries: 0,
        earlier: { id: 'a', jobId: 'j' },
      },
    },
  });
  expect(workFor(asked('2'), work({ over: true }))).toMatchObject({
    over: true,
  });
});

it('waits longer before each try, and stores no more than it may', () => {
  const now = new Date('2026-12-28T10:00:00Z');
  expect([1, 2].map((n) => nextTry(n, now))).toEqual([
    '2026-12-28T10:02:00.000Z',
    '2026-12-28T10:10:00.000Z',
  ]);
  expect([0, 5 * GIB, 900 * GIB].map(mostBytesOf)).toEqual([
    GIB,
    5 * GIB,
    20 * GIB,
  ]);
});

it('names no two files alike, and forgets none that is stored, however often it is asked', () => {
  jest.useFakeTimers({ now: new Date('2026-12-28T10:00:00Z') });
  const label = dumpLabel(new Date());
  const stored = work({ of: { db: { ...RUN, label, bytes: 9 } } });
  const second = workFor(asked('2'), stored);
  expect(second.of.db.label).not.toBe(label);
  const third = workFor(asked('3'), second);
  expect(third.of.db).toEqual(second.of.db);
  expect(third.of.db.earlier).toEqual({ id: 'a', jobId: 'j' });
  jest.useRealTimers();
});

it('waits for a person only for what was asked last', () => {
  const gaveUp = work({ gaveUp: 'Three times.' });
  const waits = (of: object, data: LastBackupWork | null, state?: S) =>
    whyLastBackupWaits(going(of, state), { lastBackup: data });
  expect(waits(asked('1'), gaveUp)).toBe('Three times.');
  expect(waits(asked('2'), gaveUp)).toBeNull();
  expect(waits(asked('1', { cannot: 'No storage.' }), null)).toBe(
    'No storage.',
  );
  expect(waits(asked('1'), gaveUp, S.REMOVED)).toBeNull();
  // Blocked by what went wrong around it, with nothing given up.
  for (const state of [S.REMOVAL_BLOCKED, S.ABANDONED]) {
    expect(waits(asked('1'), work(), state)).toMatch(/keeps trying/);
    expect(waits(asked('1'), work({ over: true }), state)).toBeNull();
  }
  const remains = [{ kind: 'last backup', reason: 'No answer from it.' }];
  const blocked = { ...(going(asked('1'), S.REMOVAL_BLOCKED) as object) };
  expect(whyLastBackupWaits({ ...blocked, remains } as never, null)).toBe(
    'No answer from it.',
  );
  expect(waits(asked('1'), work())).toBeNull();
  expect(waits({ at: '1', without: null }, gaveUp)).toBeNull();
});

it('is left asleep only by a try since that end', () => {
  const due = new Date('2026-12-28T10:00:00Z');
  const [before, after] = ['2026-12-28T09:00:00Z', '2026-12-28T10:01:00Z'];
  const left = (at: string, more: object = {}, gaveUpAt?: string) =>
    isLeftAsleep({ forLastBackup: { at, ...more }, gaveUpAt }, due);
  expect(isLeftAsleep(null, due)).toBe(false);
  expect(left(before, { reason: 'No room.' })).toBe(false);
  expect(left(after)).toBe(false);
  expect(left(after, { reason: 'No room.' })).toBe(true);
  expect(left(after, {}, before)).toBe(false);
  expect(left(after, {}, '2026-12-28T10:05:00Z')).toBe(true);
});

describe('what is shown of it', () => {
  const view = (instance: never, data: LastBackupWork | null) =>
    lastBackupView(instance, { lastBackup: data });

  it('says how far it is, and why the last try failed', () => {
    expect(view(going(asked('1')), null)).toEqual({
      state: 'going',
      reason: null,
      databases: [{ name: 'db', destination: 'Backups', stored: false }],
      automatic: false,
    });
    expect(view(going(asked('1', { auto: true })), work())).toMatchObject({
      state: 'going',
      reason: 'No answer.',
      automatic: true,
    });
    const stored = work({ of: { db: { ...RUN, bytes: 9 } } });
    expect(view(going(asked('1')), stored).databases[0].stored).toBe(true);
  });

  it('says what a person can choose once it is blocked', () => {
    const blocked = going(asked('1'), S.REMOVAL_BLOCKED);
    expect(view(blocked, work({ gaveUp: 'Three times.' }))).toMatchObject({
      state: 'blocked',
      reason: expect.stringMatching(/^Three times\. Ask .* without a last/),
    });
  });

  it('is nothing for one that waits for none', () => {
    expect(view(going(asked('1')), work({ over: true }))).toBeNull();
    expect(view(going({ at: '1', without: null }), null)).toBeNull();
    expect(view({ state: S.READY, asleep: null } as never, null)).toBeNull();
    expect(
      view({ state: S.ASLEEP, asleep: { since: '' } } as never, null),
    ).toBeNull();
  });

  it('says who asked for one that has to wake first', () => {
    const asleep = { forLastBackup: { at: 'x' } };
    const of = (leaves?: object, state = S.PREPARING) =>
      view({ state, asleep, dataWanted: { leaves } } as never, null).automatic;
    expect(of()).toBe(true);
    expect(of({ at: 'x', by: 'ann', auto: true })).toBe(true);
    expect(of({ at: 'x', by: 'ann' })).toBe(false);
    expect(of({ at: 'x', by: 'ann' }, S.ASLEEP)).toBe(false);
  });

  it('says that one past its end is woken, or could not be', () => {
    const asleep = { forLastBackup: { at: 'x', reason: 'No room.' } };
    const of = (state: S) => view({ state, asleep } as never, null);
    expect(of(S.PREPARING)).toMatchObject({ state: 'waking', reason: null });
    expect(of(S.ASLEEP)).toMatchObject({
      state: 'asleep',
      reason: expect.stringContaining('No room. Remove it with a last backup'),
    });
  });
});
