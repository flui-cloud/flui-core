jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { ANNA, SHOP, previewsWorld } from '../testing/previews-world';
import { leavingEarlier } from './leaving-earlier';
import { StackPreviewSettings, previewKey } from './stack-previews.core';

const HOUR = 3_600_000;
const START = new Date('2026-12-28T10:00:00Z');
const after = (hours: number) => new Date(START.getTime() + hours * HOUR);
const at = (hours: number) => jest.setSystemTime(after(hours));
const said = (hours: number) => after(hours).toISOString();

beforeEach(() => {
  jest.useFakeTimers({
    now: START,
    doNotFake: [
      'nextTick',
      'setImmediate',
      'clearImmediate',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'queueMicrotask',
      'hrtime',
      'performance',
    ],
  });
});
afterEach(() => jest.useRealTimers());

const DAY = {
  create: true,
  update: true,
  remove: true,
  comment: true,
  removeAfterHours: 24,
};

/** Pull request #1 with its instance running since START. */
async function running(settings: Partial<StackPreviewSettings> = DAY) {
  const w = previewsWorld(settings);
  w.github.shop.open(1, ['api/main.ts']);
  await w.rounds.run();
  await w.builtNow();
  w.settled();
  await w.rounds.run();
  const comment = () => w.github.shop.comments.map((c) => c.body).join('\n');
  return { ...w, comment };
}

describe('the instance of a pull request closed with a wait', () => {
  it('stays for as long as it was said, counted from when GitHub says it was closed', async () => {
    const w = await running();
    w.github.shop.close(1, said(2));
    at(5);
    await w.rounds.run();
    expect(w.row()).toMatchObject({ open: false, closedAt: after(2) });
    expect(w.comment()).toContain('closed, goes away on 2026-12-29 12:00 UTC');
    expect(w.comment()).toContain('Reopen the pull request before then');
    expect(w.comment()).toContain('by itself on 2026-12-29 12:00 UTC, with');
    at(25.9);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
    at(26);
    await w.rounds.run();
    expect(w.live()).toEqual([]);
    expect(w.removed).toHaveLength(1);
    expect(w.comment()).toContain('closed, and nothing of it runs');
  });

  it('is counted from when Flui noticed if GitHub does not say, and only then', async () => {
    const w = await running();
    w.github.shop.close(1, null);
    at(5);
    await w.rounds.run();
    at(20);
    await w.rounds.run();
    expect(w.row().closedAt).toEqual(after(5));
    at(28.9);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
    at(29);
    await w.rounds.run();
    expect(w.live()).toEqual([]);
  });

  it('is there no more when the wait had passed before Flui noticed', async () => {
    const w = await running();
    w.github.shop.close(1, said(1));
    at(40);
    await w.rounds.run();
    expect(w.live()).toEqual([]);
  });

  it('stays when it is reopened, and is counted anew when it is closed again', async () => {
    const w = await running();
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    w.github.shop.reopen(1);
    at(30);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
    expect(w.row()).toMatchObject({ open: true, closedAt: null });
    expect(w.comment()).toMatch(/ready at/);
    w.github.shop.close(1, said(31));
    at(54);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
    at(55);
    await w.rounds.run();
    expect(w.live()).toEqual([]);
  });

  it('is counted anew also when it was reopened and closed between two looks', async () => {
    const w = await running();
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    w.github.shop.reopen(1);
    w.github.shop.close(1, said(20));
    at(26);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
    expect(w.comment()).toContain('goes away on 2026-12-30 06:00 UTC');
  });

  it('is not removed by a look that read GitHub before it was reopened and closed', async () => {
    const w = await running();
    const [shop] = await w.pullRequests.repositoriesOf(['api', 'web']);
    w.github.shop.close(1, said(1));
    const old = await w.pullRequests.find('api', 1);
    w.github.shop.close(1, said(20));
    at(21);
    await w.rounds.run();
    at(26);
    await w.previews.follow(w.stack, shop, old);
    expect(w.removed).toEqual([]);
    expect(w.row().closedAt).toEqual(after(20));
  });

  it('never lasts beyond its own end', async () => {
    const w = await running({ ...DAY, removeAfterHours: 8760 });
    w.live()[0].expiresAt = after(10);
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    expect(w.live()[0].expiresAt).toEqual(after(10));
    expect(w.comment()).toContain('goes away on 2026-12-28 20:00 UTC');
    expect(w.comment()).not.toContain('Reopen');
    at(10);
    await w.rounds.run();
    expect(w.live()).toEqual([]);
  });

  it('goes by the settings as they are now', async () => {
    const w = await running();
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    w.stack.previews = { ...w.stack.previews, removeAfterHours: 48 };
    at(26);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
    expect(w.comment()).toContain('goes away on 2026-12-30 11:00 UTC');
    w.stack.previews = { ...w.stack.previews, remove: false };
    at(60);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
    w.stack.previews = { ...w.stack.previews, remove: true };
    await w.rounds.run();
    expect(w.live()).toEqual([]);
  });

  it('is not removed when the wait gets longer at the last moment', async () => {
    const w = await running();
    w.github.shop.close(1, said(1));
    at(26);
    const { findOne } = w.stacks;
    w.stacks.findOne = async (asked) => {
      const found = await findOne.call(w.stacks, asked);
      w.stacks.rows[0] = {
        ...w.stack,
        previews: { ...w.stack.previews, removeAfterHours: 72 },
      };
      return found;
    };
    await w.rounds.run();
    expect(w.removed).toEqual([]);
  });

  it('gets the commit it was closed without once it is reopened', async () => {
    const w = await running();
    const two = w.github.shop.push(1, 'two');
    await w.rounds.run();
    w.github.shop.close(1, said(0));
    at(1);
    await w.rounds.run();
    w.github.shop.reopen(1);
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: two });
  });

  it('is not made again after the wait by reopening alone', async () => {
    const w = await running();
    w.github.shop.push(1, 'two');
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    at(25);
    await w.rounds.run();
    expect(w.live()).toEqual([]);
    w.github.shop.reopen(1);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toEqual([]);
  });

  it('is counted anew when somebody asked for it before Flui saw it reopened', async () => {
    const w = await running();
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    w.github.shop.reopen(1);
    const [shop] = await w.pullRequests.repositoriesOf(['api', 'web']);
    const facts = await w.pullRequests.find('api', 1);
    await w.previews.ask(w.stack, shop, facts, ANNA);
    expect(w.row()).toMatchObject({ open: true, closedAt: null });
    await w.rounds.run();
    w.github.shop.close(1, null);
    at(26);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
    expect(w.row().closedAt).toEqual(after(26));
  });

  it('is not made again either when Flui had not made it', async () => {
    const w = await running();
    w.github.shop.push(1, 'two');
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    w.row().instanceId = null;
    at(25);
    await w.rounds.run();
    w.github.shop.reopen(1);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toEqual([]);
  });

  it.each([null, undefined, 0])(
    'goes at once with a wait of %p, whatever the clock of GitHub says',
    async (removeAfterHours) => {
      const w = await running({ ...DAY, removeAfterHours });
      w.github.shop.close(1, said(0.1));
      await w.rounds.run();
      expect(w.live()).toEqual([]);
    },
  );

  it('that was closed before Flui kept the time goes by what GitHub says', async () => {
    const w = await running({ ...DAY, remove: false });
    w.github.shop.close(1, said(1));
    await w.rounds.run();
    Object.assign(w.row(), { closedAt: null });
    w.stack.previews = { ...w.stack.previews, remove: true };
    at(20);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
    at(25);
    await w.rounds.run();
    expect(w.live()).toEqual([]);
  });
});

describe('what GitHub is asked about one that waits', () => {
  const looks = (w: Awaited<ReturnType<typeof running>>) =>
    w.github.shop.asked.filter((a) => a === 'pulls.get').length;

  it('is nothing until its time is up, and once more before it is removed', async () => {
    const w = await running();
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    const before = looks(w);
    for (const hours of [3, 10, 24.9]) {
      at(hours);
      await w.rounds.run();
    }
    expect(looks(w)).toBe(before);
    at(25);
    await w.rounds.run();
    expect(w.removed).toHaveLength(1);
    expect(looks(w)).toBe(before + 2);
  });

  it('counts from the settings as they are now', async () => {
    const w = await running();
    w.github.shop.close(1, said(1));
    at(3);
    await w.rounds.run();
    w.stack.previews = { ...w.stack.previews, removeAfterHours: 1 };
    await w.rounds.run();
    expect(w.live()).toEqual([]);
  });

  it.each([
    [
      'it was reopened meanwhile',
      (w: Awaited<ReturnType<typeof running>>) => w.github.shop.reopen(1),
    ],
    [
      'it was reopened and closed again meanwhile',
      (w: Awaited<ReturnType<typeof running>>) =>
        w.github.shop.close(1, said(24.9)),
    ],
    [
      'GitHub stops answering',
      (w: Awaited<ReturnType<typeof running>>) => {
        w.github.shop.down = true;
      },
    ],
  ])('removes nothing when %s', async (_, happens) => {
    const w = await running();
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    const { find } = w.pullRequests;
    w.pullRequests.find = async (...asked) => {
      const facts = await find.apply(w.pullRequests, asked);
      w.pullRequests.find = find;
      happens(w);
      return facts;
    };
    at(25);
    await w.rounds.run();
    expect(w.removed).toEqual([]);
    const isClosed = w.github.shop.pulls.get(1).state === 'closed';
    w.github.shop.down = false;
    at(49);
    await w.rounds.run();
    expect(w.removed).toHaveLength(isClosed ? 1 : 0);
  });
});

it('is not removed when it was reopened, also if GitHub never said when it was closed', async () => {
  const w = await running();
  w.github.shop.close(1, null);
  at(2);
  await w.rounds.run();
  const { find } = w.pullRequests;
  w.pullRequests.find = async (...asked) => {
    const facts = await find.apply(w.pullRequests, asked);
    w.github.shop.reopen(1);
    return facts;
  };
  at(27);
  await w.rounds.run();
  expect(w.removed).toEqual([]);
});

describe('what was asked for or waited for when it was closed', () => {
  /** With a commit a person asked for, closed before that was built. */
  async function askedThenClosed() {
    const w = await running({ ...DAY, update: false });
    const two = w.github.shop.push(1, 'two');
    const [shop] = await w.pullRequests.repositoriesOf(['api', 'web']);
    const facts = await w.pullRequests.find('api', 1);
    await w.previews.ask(w.stack, shop, facts, ANNA);
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    expect(w.row().open).toBe(false);
    return { ...w, two };
  }

  it('is still made when it is reopened in time', async () => {
    const w = await askedThenClosed();
    at(5);
    await w.rounds.run();
    w.github.shop.reopen(1);
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: w.two });
  });

  it('does not make another instance once that one is gone', async () => {
    const w = await askedThenClosed();
    w.goes(w.live()[0].id);
    w.github.shop.reopen(1);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toEqual([]);
    expect(w.row()).toMatchObject({ wantedAs: null, askedBy: null });
  });

  it('is not put on data of the original for a commit nobody asked for', async () => {
    const w = await askedThenClosed();
    Object.assign(w.live()[0], { realData: { by: ANNA } });
    w.github.shop.push(1, 'three');
    w.github.shop.reopen(1);
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).not.toEqual({ api: w.github.shop.pulls.get(1).sha });
  });

  it('does not last when the commit changed before it was seen closed', async () => {
    const w = await running({ ...DAY, update: false });
    w.github.shop.push(1, 'two');
    const [shop] = await w.pullRequests.repositoriesOf(['api', 'web']);
    const facts = await w.pullRequests.find('api', 1);
    await w.previews.ask(w.stack, shop, facts, ANNA);
    w.github.shop.push(1, 'three');
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    expect(w.row()).toMatchObject({ wantedAs: null, askedBy: null });
  });

  it('does not make a new instance by reopening alone, whoever had made the last one', async () => {
    const w = await running();
    w.github.shop.push(1, 'two');
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    w.row().instanceId = null;
    w.goes(w.live()[0].id);
    w.github.shop.reopen(1);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toEqual([]);
    w.github.shop.push(1, 'three');
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(1);
  });
});

describe('when an instance goes, for whoever looks at it alone', () => {
  async function closed(over: Partial<StackPreviewSettings> = {}) {
    const w = await running({ ...DAY, ...over });
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    const [instance] = w.live();
    Object.assign(instance, { stack: w.stack });
    const manager = {
      find: async (entity: unknown) =>
        entity === StackPullRequestEntity
          ? w.rows.rows.filter((r) => !r.open)
          : w.workflows.rows.map((r) => ({
              ...r,
              application: { stackId: SHOP },
            })),
    };
    const told = async () =>
      (await leavingEarlier(manager as never, [instance])).get(instance.id);
    return { ...w, instance, told };
  }

  it('is earlier than its own end while it waits', async () => {
    const w = await closed();
    expect(await w.told()).toEqual(after(25));
    w.instance.expiresAt = after(20);
    expect(await w.told()).toEqual(after(20));
  });

  it('is its own end otherwise', async () => {
    const w = await closed();
    const followed = w.workflows.rows.filter(
      (r) => r.githubRepositoryId !== '42',
    );
    w.workflows.rows.splice(0, w.workflows.rows.length, ...followed);
    expect(await w.told()).toBeUndefined();
    const off = await closed({ remove: false });
    expect(await off.told()).toBeUndefined();
    const leaving = await closed();
    Object.assign(leaving.instance, { cleaningSince: new Date() });
    expect(await leaving.told()).toBeUndefined();
  });
});

const seedOf = (n: number) => {
  let x = n * 7919 + 17;
  return () => {
    x = (x * 48271) % 2147483647;
    return (x - 1) / 2147483646;
  };
};

/** The process ends at a call to the database, and what it held stays held. */
function mortal(w: Awaited<ReturnType<typeof running>>) {
  const life = { left: Infinity, dead: false };
  const step = () => {
    if (life.dead || --life.left < 0) {
      life.dead = true;
      throw new Error('the process died');
    }
  };
  const guard = (target: object, name: string) => {
    const real = (target as Record<string, (...a: unknown[]) => unknown>)[name];
    Object.assign(target, {
      [name]: async (...args: unknown[]) => {
        step();
        const answer = await real.apply(target, args);
        step();
        return answer;
      },
    });
  };
  for (const name of ['update', 'findOne', 'find']) guard(w.rows, name);
  guard(w.instances, 'findOne');
  const { createQueryBuilder } = w.rows;
  w.rows.createQueryBuilder = () => {
    step();
    return createQueryBuilder.apply(w.rows);
  };
  const { removes } = w.states;
  w.states.removes = (id) => {
    step();
    removes(id);
    step();
  };
  return life;
}

describe('any order of closing, reopening, pushing, waiting and dying', () => {
  const RUNS = Number(process.env.SEQUENCES ?? 60);

  it(`removes only what is closed for long enough, and always that (${RUNS} sequences)`, async () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      jest.setSystemTime(START);
      const random = seedOf(seed);
      const pick = <T>(all: T[]): T => all[Math.floor(random() * all.length)];
      const wait = pick([1, 6, 24, 72]);
      const recreate = random() < 0.5;
      const w = await running({ ...DAY, removeAfterHours: wait, recreate });
      const life = mortal(w);
      const pull = w.github.shop.pulls.get(1);
      const due = () =>
        pull.state === 'closed' &&
        Date.now() >= new Date(pull.closedAt).getTime() + wait * HOUR;
      const early: string[] = [];
      w.states.before = () => {
        if (!due()) early.push(`seed ${seed}`);
      };
      const history: string[] = [];
      for (let step = 0; step < 14; step++) {
        const what = pick(['close', 'reopen', 'push', 'pass', 'pass', 'die']);
        history.push(what);
        if (what === 'close' && pull.state === 'open') w.github.shop.close(1);
        if (what === 'reopen') w.github.shop.reopen(1);
        if (what === 'push') w.github.shop.push(1, `${seed}-${step}`);
        if (what === 'die') {
          life.left = Math.floor(random() * 30);
          await w.rounds.run();
          Object.assign(life, { left: Infinity, dead: false });
        }
        // Longer than whoever died may hold it.
        const passes = what === 'pass' ? pick([0.5, 5, 30]) : 0.2;
        jest.setSystemTime(Date.now() + passes * HOUR);
        const before = w.live().map((i) => i.id);
        const wasDue = due();
        await w.builtNow();
        w.settled();
        await w.rounds.run();
        const told = `seed ${seed}: ${history.join(' ')}`;
        const row = w.row();
        if (pull.state === 'open') {
          expect([told, row.open, row.closedAt]).toEqual([told, true, null]);
          expect([told, w.live().map((i) => i.id)]).toEqual([
            told,
            expect.arrayContaining(before),
          ]);
        } else {
          expect([told, row.open, row.closedAt]).toEqual([
            told,
            false,
            new Date(pull.closedAt),
          ]);
          expect([told, w.live().map((i) => i.id)]).toEqual([
            told,
            wasDue ? [] : before,
          ]);
        }
        expect(w.live().length).toBeLessThanOrEqual(1);
        expect(early).toEqual([]);
        for (const { originKey, state } of w.live()) {
          expect([originKey, state]).toEqual([previewKey('42', 1), S.READY]);
        }
      }
    }
  }, 120_000);
});

describe('one that sleeps when its last backup is due', () => {
  const KEPT = { ...DAY, lastBackup: true };

  it('stays where it is, and GitHub is not asked again for one left asleep', async () => {
    const w = await running(KEPT);
    expect(w.comment()).toContain('by itself on 2027-01-31 18:00 UTC.');
    expect(w.comment()).not.toContain('with the data in it');
    w.github.shop.close(1, said(1));
    at(2);
    await w.rounds.run();
    w.leaving.stays = true;
    at(26);
    await w.rounds.run();
    expect(w.leaving.asked).toEqual([after(25)]);
    expect(w.live()).toHaveLength(1);
    expect(w.row()).toMatchObject({ open: false });
    Object.assign(w.live()[0], {
      state: S.ASLEEP,
      asleep: {
        forLastBackup: { at: after(26).toISOString(), reason: 'No room.' },
      },
    });
    await w.rounds.run();
    expect(w.comment()).toContain('the pull request is closed');
    expect(w.comment()).toContain('goes away soon');
    expect(w.comment()).not.toContain('Reopen');
    const asked = w.leaving.asked.length;
    at(27);
    await w.rounds.run();
    expect(w.leaving.asked).toHaveLength(asked);
    expect(w.removed).toEqual([]);
    // Turned off for the stack, it still waits for whoever was told that it does.
    w.stack.previews = { ...w.stack.previews, lastBackup: false };
    await w.rounds.run();
    expect(w.leaving.asked).toHaveLength(asked);
    expect(w.live()).toHaveLength(1);
  });
});
