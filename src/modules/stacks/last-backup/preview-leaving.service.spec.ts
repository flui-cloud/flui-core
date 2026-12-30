jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ConflictException } from '@nestjs/common';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { previewKey } from '../previews/stack-previews.core';
import { INSTANCE, REQUESTER, executorWorld } from '../testing/executor-world';

const USER = { userId: REQUESTER } as never;
const HOUR = 3_600_000;
const OF = [{ applicationId: 'db', name: 'db' }];

/** Ready, made for a pull request, and past its end; its stack keeps last backups. */
async function ended({
  previews = { lastBackup: true, by: 'ann' } as object | null,
} = {}) {
  const w = await executorWorld();
  await w.drive();
  for (const app of w.own()) app.replicas ||= 1;
  w.instance.originKey = previewKey('42', 1);
  w.stackRow.previews = previews;
  w.lastBackups.plan.of = OF;
  const end = (ago = 1000) =>
    (w.instance.expiresAt = new Date(Date.now() - ago));
  const fallAsleep = async () => {
    await w.sleep.sleep(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.ASLEEP);
    w.lastBackups.plan.whyNot = { kind: 'asleep', reason: 'It is asleep.' };
  };
  const asked = () => w.instance.dataWanted?.lastBackup;
  return { ...w, end, fallAsleep, asked };
}

describe('an instance whose end came', () => {
  it.each<[string, object | null, string | undefined]>([
    ['nothing is said of a last backup', { by: 'ann' }, undefined],
    ['its stack has no settings', null, undefined],
    ['a person made it', { lastBackup: true, by: 'ann' }, 'by-hand'],
  ])('goes as before when %s', async (_, previews, key) => {
    const w = await ended({ previews });
    if (key) w.instance.originKey = key;
    w.end();
    await w.rounds.run();
    expect(w.instance.state).toBe(S.REMOVING);
    expect(w.asked()).toBeUndefined();
    expect(w.lastBackups.whose).toEqual([]);
  });

  it('goes with one, in the name of who saved the settings', async () => {
    const w = await ended();
    w.end();
    await w.rounds.run();
    expect(w.instance.state).toBe(S.REMOVING);
    expect(w.lastBackups.whose).toEqual([{ by: 'ann' }]);
    expect(w.asked()).toEqual({
      at: expect.any(String),
      by: 'ann',
      auto: true,
      stack: 'Shop',
      of: OF,
    });
  });

  it('goes without one, saying why, when there is nothing that may be kept', async () => {
    const w = await ended();
    const reason = 'It holds data of the original that is not anonymized.';
    w.lastBackups.plan.whyNot = { kind: 'unwanted', reason };
    w.end();
    await w.rounds.run();
    expect(w.instance.state).toBe(S.REMOVING);
    expect(w.asked()).toEqual({ at: expect.any(String), without: reason });
  });

  it('waits for a person when none can be made', async () => {
    const w = await ended();
    const reason = 'There is no storage.';
    w.lastBackups.plan.whyNot = { kind: 'other', reason };
    w.end();
    await w.rounds.run();
    expect(w.instance.state).toBe(S.REMOVING);
    expect(w.asked()).toMatchObject({ of: [], cannot: reason });
  });

  const because = 'So it is.';
  it.each<[string, { kind: string } | null, object | null, S]>([
    ['off', null, { backedUp: false, because: null, stays: false }, S.REMOVING],
    ['on', null, { backedUp: true, because: null, stays: false }, S.REMOVING],
    [
      'on',
      { kind: 'unwanted' },
      { backedUp: false, because, stays: false },
      S.REMOVING,
    ],
    [
      'on',
      { kind: 'other' },
      {
        backedUp: false,
        because: `${because} It is not removed until somebody chooses.`,
        stays: true,
      },
      S.REMOVING,
    ],
    [
      'on',
      { kind: 'busy' },
      { backedUp: true, because: null, stays: false },
      S.READY,
    ],
  ])(
    'is foreseen as it then goes, with last backups %s and %j',
    async (setting, whyNot, foreseen, state) => {
      const w = await ended({
        previews: { lastBackup: setting === 'on', by: 'ann' },
      });
      if (whyNot) w.lastBackups.plan.whyNot = { ...whyNot, reason: because };
      const due = w.end();
      const settings = w.stackRow.previews as never;
      expect(await w.leaving.foresee(INSTANCE, due, settings)).toEqual(
        foreseen,
      );
      await w.rounds.run();
      expect(w.instance.state).toBe(state);
      const kept = w.asked() as { of?: object[] } | undefined;
      if (state === S.REMOVING) {
        expect(!!kept?.of?.length).toBe(!!(foreseen as any).backedUp);
      }
    },
  );

  it('is foreseen to stay when it could not be woken, also with last backups off', async () => {
    const w = await ended();
    await w.fallAsleep();
    const due = w.end();
    w.instance.asleep.forLastBackup = {
      at: new Date().toISOString(),
      reason: 'There is no room.',
    };
    for (const lastBackup of [true, false]) {
      const settings = { lastBackup, by: 'ann' };
      expect(await w.leaving.foresee(INSTANCE, due, settings)).toBeNull();
    }
  });

  it('stays while something is done to it, but not for ever', async () => {
    const w = await ended();
    const reason = 'Something is being done to it.';
    w.lastBackups.plan.whyNot = { kind: 'busy', reason };
    // Flui was off when its end came: nobody has looked at it before.
    w.end(3 * HOUR);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
    const { heldUpSince } = w.instance.dataWanted;
    expect(Date.parse(heldUpSince)).toBeGreaterThan(Date.now() - 60_000);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await w.rounds.run();
    expect(w.instance.dataWanted).toEqual({ heldUpSince });
    const first = (ago: number) =>
      (w.instance.dataWanted.heldUpSince = new Date(
        Date.now() - ago,
      ).toISOString());
    first(2 * HOUR - 60_000);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
    first(2 * HOUR);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.REMOVING);
    expect(w.asked()).toMatchObject({ cannot: reason });
  });

  it('has as long again for what is done to it at a later end', async () => {
    const w = await ended();
    w.lastBackups.plan.whyNot = { kind: 'busy', reason: 'So it is.' };
    w.instance.dataWanted = {
      heldUpSince: new Date(Date.now() - 30 * HOUR).toISOString(),
    };
    w.end();
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
    expect(
      Date.parse(w.instance.dataWanted.heldUpSince),
    ).toBeGreaterThanOrEqual(w.instance.expiresAt.getTime());
  });

  it('keeps what was asked of it meanwhile when Flui writes that it waits', async () => {
    const w = await ended();
    w.lastBackups.plan.whyNot = { kind: 'busy', reason: 'So it is.' };
    w.end();
    w.instance.state = S.PREPARING;
    const { plan } = w.planned;
    w.planned.plan = async (...of) => {
      w.planned.plan = plan;
      await w.work.ask({ ...w.instance }, { dataChecked: true });
      return plan(...of);
    };
    expect(await w.leaving.leave({ ...w.instance }, w.instance.expiresAt)).toBe(
      false,
    );
    expect(w.instance.dataWanted).toEqual({ checked: w.instance.generation });
  });

  it('stays when it was given more time while Flui looked at it', async () => {
    const w = await ended();
    w.end();
    const plan = w.planned.plan;
    w.planned.plan = async (...of) => {
      w.instance.expiresAt = new Date(Date.now() + HOUR);
      return plan(...of);
    };
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
    expect(w.asked()).toBeUndefined();
  });

  it('is looked at again when it changed meanwhile', async () => {
    const w = await ended();
    w.end();
    const plan = w.planned.plan;
    let looks = 0;
    w.planned.plan = async (...of) => {
      if (!looks++) w.instance.generation += 1;
      return plan(...of);
    };
    await w.executor.advance(INSTANCE);
    expect(looks).toBe(2);
    expect(w.asked()).toMatchObject({ of: OF });
  });
});

describe('one that sleeps when its end comes', () => {
  it('is woken once, then goes with its backup', async () => {
    const w = await ended();
    await w.fallAsleep();
    w.end();
    await w.rounds.run();
    expect(w.instance).toMatchObject({
      state: S.PREPARING,
      asleep: { forLastBackup: { at: expect.any(String) } },
    });
    const { generation } = w.instance;
    await w.rounds.run();
    expect(w.instance).toMatchObject({ state: S.PREPARING, generation });
    w.lastBackups.plan.whyNot = null;
    for (let i = 0; i < 40 && w.instance.state === S.PREPARING; i++) {
      await w.executor.advance(INSTANCE);
      w.settleReleases();
    }
    await w.rounds.run();
    expect(w.instance.state).toBe(S.REMOVING);
    expect(w.asked()).toMatchObject({ of: OF });
  });

  it('stays asleep without room for it, is not tried again, and a person can ask', async () => {
    const w = await ended();
    await w.fallAsleep();
    w.admission.assertRoomAgain = async () => {
      throw new ConflictException('There is no room.');
    };
    w.end();
    await w.rounds.run();
    expect(w.instance).toMatchObject({
      state: S.ASLEEP,
      asleep: { forLastBackup: { reason: 'There is no room.' } },
    });
    const looks = w.lastBackups.whose.length;
    await w.rounds.run();
    await w.executor.advance(INSTANCE);
    expect(w.instance.state).toBe(S.ASLEEP);
    expect(w.lastBackups.whose).toHaveLength(looks);

    await expect(w.leaving.wakeAgain(INSTANCE)).rejects.toMatchObject({
      response: { code: 'LAST_BACKUP_NOT_POSSIBLE' },
    });
    w.admission.assertRoomAgain = async () => undefined;
    await w.leaving.wakeAgain(INSTANCE);
    expect(w.instance.state).toBe(S.PREPARING);
  });

  it('is left alone when somebody else began something with it meanwhile', async () => {
    const w = await ended();
    await w.fallAsleep();
    w.end();
    const seen = { ...w.instance };
    w.instance.generation += 1;
    expect(await w.leaving.leave(seen, seen.expiresAt)).toBe(false);
    expect(w.instance.state).toBe(S.ASLEEP);
    expect(w.instance.asleep.forLastBackup).toBeUndefined();
  });

  it('is woken again for a later end', async () => {
    const w = await ended();
    await w.fallAsleep();
    w.instance.asleep = {
      ...w.instance.asleep,
      forLastBackup: {
        at: new Date(Date.now() - 2 * HOUR).toISOString(),
        reason: 'There was no room.',
      },
    };
    w.end();
    await w.rounds.run();
    expect(w.instance.state).toBe(S.PREPARING);
  });

  const awake = async (w: Awaited<ReturnType<typeof ended>>) => {
    w.lastBackups.plan.whyNot = null;
    for (let i = 0; i < 40 && w.instance.state === S.PREPARING; i++) {
      await w.executor.advance(INSTANCE);
      w.settleReleases();
    }
  };
  /** Left asleep at its end, for want of room. */
  const left = async () => {
    const w = await ended();
    await w.fallAsleep();
    const { assertRoomAgain } = w.admission;
    w.admission.assertRoomAgain = async () => {
      throw new ConflictException('There is no room.');
    };
    w.end();
    await w.rounds.run();
    const remove = (lastBackup?: boolean) =>
      w.service.remove(USER, w.instance.projectId, INSTANCE, {
        lastBackup,
        keyId: 'key-1',
      });
    const makeRoom = () => (w.admission.assertRoomAgain = assertRoomAgain);
    return { ...w, remove, makeRoom };
  };

  it.each<[string, (w: Awaited<ReturnType<typeof ended>>) => void]>([
    ['the settings are turned off', (w) => (w.stackRow.previews = null)],
    ['its end moves', (w) => w.end(-24 * HOUR)],
  ])(
    'goes with a backup in the name of who asked for it, though %s meanwhile',
    async (_, meanwhile) => {
      const w = await left();
      w.makeRoom();
      await w.remove(true);
      await w.leaving.wakeAgain(INSTANCE);
      expect(w.instance.state).toBe(S.PREPARING);
      meanwhile(w);
      await awake(w);
      await w.rounds.run();
      expect(w.instance.state).toBe(S.REMOVING);
      expect(w.asked()).toEqual({
        at: expect.any(String),
        by: REQUESTER,
        keyId: 'key-1',
        stack: 'Shop',
        of: OF,
      });
    },
  );

  it('is asked for in time to say that none can be made', async () => {
    const w = await left();
    w.lastBackups.plan.whyNot = { kind: 'other', reason: 'No storage.' };
    await expect(w.remove(true)).rejects.toMatchObject({
      response: { code: 'LAST_BACKUP_NOT_POSSIBLE' },
    });
    expect(w.instance.dataWanted?.leaves?.auto).toBe(true);
  });

  it('waits for whoever asked for it when nothing of it may be kept after all', async () => {
    const w = await left();
    w.makeRoom();
    await w.remove(true);
    await w.leaving.wakeAgain(INSTANCE);
    await awake(w);
    const reason = 'It holds data of the original.';
    w.lastBackups.plan.whyNot = { kind: 'unwanted', reason };
    await w.rounds.run();
    expect(w.asked()).toMatchObject({ of: [], cannot: reason });
  });

  it('is not given more time once somebody was told that it goes', async () => {
    const w = await left();
    w.makeRoom();
    await w.remove(true);
    await w.leaving.wakeAgain(INSTANCE);
    await expect(
      w.service.extend(
        USER,
        w.instance.projectId,
        INSTANCE,
        new Date(Date.now() + HOUR),
      ),
    ).rejects.toThrow();
  });

  it('does not go by itself when whoever asked was told that it cannot be woken', async () => {
    const w = await left();
    await w.remove(true);
    await expect(w.leaving.wakeAgain(INSTANCE)).rejects.toThrow();
    w.makeRoom();
    w.end(-24 * HOUR);
    await w.sleep.wake(USER, w.instance.projectId, INSTANCE);
    await awake(w);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
  });

  /** Asked for with a backup, woken for it, and asleep again: the room it was told of never came. */
  const gaveUp = async () => {
    const w = await left();
    w.makeRoom();
    await w.remove(true);
    await w.leaving.wakeAgain(INSTANCE);
    expect(w.instance.dataWanted.leaves.auto).toBeUndefined();
    const api = w.appOf('api');
    w.standing.set(api.id, 'no_room');
    for (let i = 0; i < 6; i++) await w.executor.advance(INSTANCE);
    expect(w.instance.state).toBe(S.PREPARING);
    w.attemptsOf().at(-1).createdAt = new Date(Date.now() - HOUR);
    w.standing.set(api.id, 'no_room');
    expect(await w.drive()).toBe(S.ASLEEP);
    w.standing.clear();
    return w;
  };
  const inADay = () => new Date(Date.now() + 24 * HOUR);

  it('that went back to sleep goes in the name of nobody once a person wakes it', async () => {
    const w = await gaveUp();
    const { projectId } = w.instance;
    await w.service.extend(USER, projectId, INSTANCE, inADay());
    await w.sleep.wake(USER, projectId, INSTANCE);
    await awake(w);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
  });

  it('that went back to sleep is removed by a plain removal', async () => {
    const w = await gaveUp();
    await w.remove();
    expect(w.instance.state).toBe(S.REMOVING);
  });

  it('that went back to sleep stays when its pull request is reopened with a new commit', async () => {
    const w = await gaveUp();
    // Closed before its own end, which is still to come.
    w.instance.expiresAt = inADay();
    await w.sleep.wakeUp({ ...w.instance });
    await awake(w);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
    expect(w.asked()).toBeUndefined();
  });

  it('that went back to sleep still goes with a backup when asked for again', async () => {
    const w = await gaveUp();
    await w.remove(true);
    await w.leaving.wakeAgain(INSTANCE);
    await awake(w);
    await w.rounds.run();
    expect(w.asked()).toMatchObject({ by: REQUESTER, of: OF });
    expect(w.asked()).not.toHaveProperty('auto');
  });

  it('is asked for once, however often, while it wakes', async () => {
    const w = await left();
    w.makeRoom();
    await w.remove(true);
    await w.leaving.wakeAgain(INSTANCE);
    const { generation, dataWanted } = structuredClone(w.instance);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await w.remove(true);
    await w.leaving.wakeAgain(INSTANCE);
    expect(w.instance).toMatchObject({
      state: S.PREPARING,
      generation,
      dataWanted,
    });
  });

  it('goes for whoever asks while Flui wakes it by itself, wherever its end is then', async () => {
    const w = await ended();
    await w.fallAsleep();
    w.end();
    await w.rounds.run();
    expect(w.instance.state).toBe(S.PREPARING);
    await w.service.remove(USER, w.instance.projectId, INSTANCE, {
      lastBackup: true,
    });
    expect(w.instance.dataWanted.leaves).toEqual({
      at: expect.any(String),
      by: REQUESTER,
    });
    w.instance.expiresAt = inADay();
    await awake(w);
    await w.rounds.run();
    expect(w.asked()).toMatchObject({ by: REQUESTER, of: OF });
    expect(w.asked()).not.toHaveProperty('auto');
  });

  it('is refused as before while it wakes for something else', async () => {
    const w = await ended();
    await w.fallAsleep();
    w.instance.expiresAt = inADay();
    await w.sleep.wake(USER, w.instance.projectId, INSTANCE);
    await expect(
      w.service.remove(USER, w.instance.projectId, INSTANCE, {
        lastBackup: true,
      }),
    ).rejects.toMatchObject({ response: { code: 'LAST_BACKUP_NOT_POSSIBLE' } });
    expect(w.instance.dataWanted?.leaves).toBeUndefined();
  });

  it('is not given more time when it is told to go at that very moment', async () => {
    const w = await left();
    const { expiresAt } = w.instance;
    const { extend } = w.admission;
    w.admission.extend = async (...of) => {
      await w.remove(true);
      return extend(...of);
    };
    await expect(
      w.service.extend(USER, w.instance.projectId, INSTANCE, inADay()),
    ).rejects.toMatchObject({ response: { code: 'STACK_INSTANCE_LEAVING' } });
    expect(w.instance.expiresAt).toEqual(expiresAt);
    expect(w.instance.asleep.forLastBackup).toBeDefined();
  });

  it.each<[string, object | null]>([
    ['wakes it', null],
    [
      'finds its storage out of reach',
      { kind: 'busy', reason: 'It does not answer.' },
    ],
  ])(
    'keeps what a person was told at the very moment Flui %s by itself',
    async (_, found) => {
      const w = await left();
      w.makeRoom();
      const { plan } = w.planned;
      w.planned.plan = async (...of) => {
        w.planned.plan = plan;
        await w.remove(true);
        const seen = await plan(...of);
        return found ? { ...seen, whyNot: found as never } : seen;
      };
      // Its pull request was closed again since it could not be woken.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const due = new Date();
      const seen = { ...w.instance };
      expect(await w.leaving.leave(seen, due)).toBe(false);
      expect(w.planned.plan).toBe(plan);
      expect(w.instance.dataWanted.leaves).toEqual({
        at: expect.any(String),
        by: REQUESTER,
        keyId: 'key-1',
      });
      expect(w.instance.state).toBe(S.ASLEEP);
      await w.rounds.run();
      expect(w.instance.state).toBe(S.PREPARING);
      await awake(w);
      await w.rounds.run();
      expect(w.asked()).toMatchObject({ by: REQUESTER, of: OF });
      expect(w.asked()).not.toHaveProperty('auto');
    },
  );

  it('waits for a person also when the settings are turned off', async () => {
    const w = await left();
    w.stackRow.previews = null;
    await w.rounds.run();
    expect(w.instance.state).toBe(S.ASLEEP);
    await w.remove(false);
    expect(w.instance.state).toBe(S.REMOVING);
  });

  it('keeps its backup when the settings are turned off while it wakes for it', async () => {
    const w = await ended();
    await w.fallAsleep();
    w.end();
    await w.rounds.run();
    w.stackRow.previews = null;
    await awake(w);
    await w.rounds.run();
    expect(w.asked()).toMatchObject({ by: 'ann', auto: true, of: OF });
  });

  it('is no longer past its end when it is given more time', async () => {
    const w = await left();
    expect(w.instance.asleep.forLastBackup).toBeDefined();
    await w.service.extend(
      USER,
      w.instance.projectId,
      INSTANCE,
      new Date(Date.now() + HOUR),
    );
    expect(w.instance).toMatchObject({
      state: S.ASLEEP,
      asleep: { by: 'person' },
    });
    expect(w.instance.asleep.forLastBackup).toBeUndefined();
  });

  it('is woken past its end for nothing else', async () => {
    const w = await ended();
    await w.fallAsleep();
    w.end();
    await expect(
      w.sleep.wake(USER, w.instance.projectId, INSTANCE),
    ).rejects.toThrow();
    const root = join(__dirname, '../..');
    const using = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
      .filter((f) => readFileSync(join(root, f), 'utf8').includes('pastItsEnd'))
      .sort();
    expect(using).toEqual([
      'stacks/last-backup/preview-leaving.service.ts',
      'stacks/sleep/instance-sleep.service.ts',
    ]);
  });
});
