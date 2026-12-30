jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { INSTANCE, REQUESTER, executorWorld } from '../testing/executor-world';
import type { LastBackupWanted, LastBackupWork } from './last-backup.core';

const USER = { userId: REQUESTER } as never;
const OF = [{ applicationId: 'db', name: 'db' }];

async function ready() {
  const w = await executorWorld();
  await w.drive();
  w.lastBackups.plan.of = OF;
  const asked = () => w.instance.dataWanted?.lastBackup;
  return {
    ...w,
    asked,
    remove: (lastBackup?: boolean, keyId?: string) =>
      w.service.remove(USER, w.instance.projectId, INSTANCE, {
        lastBackup,
        keyId,
      }),
    /** What whoever works on it wrote down of the backup asked for now. */
    worked: (work: Partial<LastBackupWork>) => {
      w.instance.data = {
        ...w.instance.data,
        lastBackup: { asked: asked().at, of: {}, ...work },
      };
    },
  };
}

describe('the removal of an instance by a person', () => {
  it('says nothing of a last backup unless it is asked for', async () => {
    const w = await ready();
    await w.remove();
    expect(w.instance.state).toBe(S.REMOVING);
    expect(w.asked()).toBeUndefined();
    expect(w.lastBackups.whose).toEqual([]);
  });

  it('waits for one, in the name and with the key of who asks', async () => {
    const w = await ready();
    await w.remove(true, 'key-1');
    expect(w.instance.state).toBe(S.REMOVING);
    expect(w.asked()).toEqual({
      at: expect.any(String),
      by: REQUESTER,
      keyId: 'key-1',
      stack: 'Shop',
      of: OF,
    });
    expect(w.lastBackups.whose).toEqual([
      { by: REQUESTER, keyId: 'key-1', user: USER },
    ]);
  });

  it('is refused with the reason when none can be made, and nothing goes', async () => {
    const w = await ready();
    const reason = 'There is no storage.';
    w.lastBackups.plan.whyNot = { kind: 'other', reason };
    await expect(w.remove(true)).rejects.toMatchObject({
      response: { code: 'LAST_BACKUP_NOT_POSSIBLE', message: reason },
    });
    expect(w.instance.state).toBe(S.READY);
  });

  it('asked twice is one, and a plain removal leaves it as it is', async () => {
    const w = await ready();
    await w.remove(true);
    const [first, { generation }] = [w.asked(), { ...w.instance }];
    await w.remove(true);
    await w.remove();
    expect(w.asked()).toEqual(first);
    expect(w.instance).toMatchObject({ state: S.REMOVING, generation });
  });

  it('tries again one that waits for a person', async () => {
    const w = await ready();
    await w.remove(true);
    const first = w.asked() as LastBackupWanted;
    w.worked({ gaveUp: 'It could not be made.' });
    w.instance.state = S.REMOVAL_BLOCKED;
    const { generation } = w.instance;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await w.remove(true);
    expect(w.asked()).toMatchObject({ of: OF });
    expect(w.asked().at).not.toBe(first.at);
    expect(w.instance).toMatchObject({
      state: S.REMOVING,
      generation: generation + 1,
      remains: [],
    });
  });

  it.each([S.REMOVAL_BLOCKED, S.ABANDONED])(
    'can still be chosen for one that is %s by what went wrong',
    async (state) => {
      for (const lastBackup of [true, false]) {
        const w = await ready();
        await w.remove(true);
        const first = w.asked();
        w.instance.state = state;
        await new Promise((resolve) => setTimeout(resolve, 5));
        await w.remove(lastBackup);
        expect(w.instance.state).toBe(S.REMOVING);
        expect(w.asked().at).not.toBe(first.at);
        expect('of' in w.asked()).toBe(lastBackup);
      }
    },
  );

  it('goes without one that is waited for only when that is said', async () => {
    const w = await ready();
    await w.remove(true);
    await w.remove(false);
    expect(w.asked()).toEqual({ at: expect.any(String), without: null });
    const { generation } = w.instance;
    await w.remove(false);
    expect(w.instance.generation).toBe(generation);
  });

  it('has nothing to choose once its backup is stored', async () => {
    const w = await ready();
    await w.remove(true);
    const first = w.asked();
    w.worked({ over: true });
    await w.remove(false);
    expect(w.asked()).toEqual(first);
    w.lastBackups.plan.whyNot = { kind: 'other', reason: 'It is going.' };
    await expect(w.remove(true)).rejects.toMatchObject({
      response: { code: 'LAST_BACKUP_NOT_POSSIBLE' },
    });
  });

  it('asks for the right to remove before anything else', async () => {
    const w = await ready();
    w.access.refuses.add('delete');
    await expect(w.remove(true)).rejects.toThrow();
    expect(w.lastBackups.whose).toEqual([]);
  });

  it('only leaves one that sleeps past its end to be woken', async () => {
    const w = await ready();
    Object.assign(w.instance, {
      state: S.ASLEEP,
      asleep: {
        since: '',
        by: 'idle',
        copies: {},
        forLastBackup: { at: '2026-12-28T10:00:00Z', reason: 'No room.' },
      },
    });
    w.lastBackups.plan.whyNot = { kind: 'asleep', reason: 'It is asleep.' };
    await w.remove(true, 'key-1');
    expect(w.instance.state).toBe(S.ASLEEP);
    expect(w.instance.dataWanted.leaves).toEqual({
      at: expect.any(String),
      by: REQUESTER,
      keyId: 'key-1',
    });
    await w.remove();
    expect(w.instance.state).toBe(S.ASLEEP);
    await w.remove(false);
    expect(w.instance.state).toBe(S.REMOVING);
  });
});
