jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ConflictException } from '@nestjs/common';
import { shaOf } from '../../preview-builds/testing/fake-github';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import {
  ANNA,
  BRUNO,
  CLUSTER,
  SHOP,
  previewsWorld,
} from '../testing/previews-world';
import { instanceNotIsolated } from '../stack-errors';
import { DATA_IN_DOUBT } from './preview-stops.core';
import { StackPreviewSettings, previewKey } from './stack-previews.core';

const ALL = { create: true, update: true, remove: true, recreate: true };
const FIRST = shaOf('1-1');

/** Pull request #1 of the folder of `api`, with its instance running. */
async function running(settings: Partial<StackPreviewSettings> = ALL) {
  const w = previewsWorld(settings);
  w.github.shop.open(1, ['api/main.ts']);
  await w.rounds.run();
  await w.builtNow();
  w.settled();
  await w.rounds.run();
  return w;
}

describe('a stack with everything off', () => {
  it.each([
    ['never set', null],
    ['turned off', {}],
  ])('%s: nothing is done, and GitHub is not even asked', async (_, set) => {
    const w = previewsWorld(set);
    const { shop } = w.github;
    shop.open(1, ['api/main.ts']);
    const event = async () => {
      await w.rounds.heard('42', 1);
      await w.rounds.run();
    };
    await event();
    shop.push(1, 'two');
    await event();
    shop.close(1);
    await event();
    shop.reopen(1);
    await event();
    expect([shop.asked, w.rows.rows, w.instances.rows, w.calls]).toEqual([
      [],
      [],
      [],
      [],
    ]);
  });
});

describe('each switch alone', () => {
  it('only `create`: made once, not updated, not removed', async () => {
    const w = await running({ create: true });
    expect(w.running()).toEqual({ api: FIRST });
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: FIRST });
    w.github.shop.close(1);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
    expect(w.calls).toEqual([`create ${previewKey('42', 1)}`]);
  });

  it('only `update` and `remove`: none is made, and one a person made follows', async () => {
    const w = previewsWorld({ update: true, remove: true });
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    await w.builtNow();
    expect([w.instances.rows, w.rows.rows]).toEqual([[], []]);

    await w.instances.save(
      w.instances.create({
        stackId: SHOP,
        projectId: 'p1',
        originKey: previewKey('42', 1),
        state: S.READY,
        generation: 1,
        expiresAt: new Date(Date.now() + 86_400_000),
        versions: [
          { component: 'api', from: 'pull_request', ref: '1', commit: FIRST },
        ],
      } as never),
    );
    await w.rounds.run();
    expect(w.calls).toEqual([]);
    const two = w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: two });
    expect(w.live()).toHaveLength(1);
    w.github.shop.close(1);
    await w.rounds.run();
    expect(w.live()).toHaveLength(0);
  });

  it('only `recreate`: one comes back when it is reopened, not when it is opened', async () => {
    const w = await running({ create: true, remove: true });
    w.github.shop.close(1);
    await w.rounds.run();
    Object.assign(w.stack.previews, {
      create: false,
      remove: false,
      recreate: true,
    });
    w.github.shop.open(2, ['api/main.ts']);
    w.github.shop.reopen(1);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live().map((i) => i.originKey)).toEqual([previewKey('42', 1)]);
  });

  it('without `recreate` a reopened one gets its own again at the next commit', async () => {
    const w = await running({ create: true, remove: true });
    w.github.shop.close(1);
    await w.rounds.run();
    w.github.shop.reopen(1);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(0);
    const two = w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: two });
  });

  it('leaves the pull requests that were open before alone until their next commit', async () => {
    const w = previewsWorld(ALL);
    w.github.shop.open(1, ['api/main.ts'], {
      createdAt: '2020-01-01T00:00:00Z',
    });
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(0);
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(1);
  });
});

describe('what runs in it', () => {
  it('is the build of what changed, on the cluster and for the time chosen, in the name of whoever turned it on', async () => {
    const w = previewsWorld({ ...ALL, hours: 5, clusterId: 'c2' });
    w.says('api', { LOG_LEVEL: 'debug' });
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    await w.builtNow();
    const [made] = w.live() as never as Record<string, any>[];
    expect(made).toMatchObject({
      clusterId: 'c2',
      requestedBy: ANNA,
      origin: {
        via: 'pull_request',
        pullRequest: { repository: 'acme/shop', number: 1 },
      },
      answers: { api: { LOG_LEVEL: { use: 'value', value: 'debug' } } },
    });
    expect(made.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(
      5 * 3_600_000,
    );
    // The other folder and the other repository are not named: they keep what they have.
    expect(made.versions).toEqual([
      {
        component: 'api',
        from: 'pull_request',
        ref: '1',
        commit: FIRST,
        image: {
          ref: expect.stringMatching(
            /^registry\.example\.test\/apps\/api.*@sha256:/,
          ),
          digest: expect.stringMatching(/^sha256:/),
        },
      },
    ]);
  });

  it('is both folders when both changed, only once both are built', async () => {
    const w = previewsWorld(ALL);
    w.github.shop.open(1, ['api/main.ts', 'web/index.html']);
    await w.rounds.run();
    w.github.shop.runs[0].status = 'completed';
    w.github.shop.runs[0].conclusion = 'success';
    await w.rounds.run();
    await w.rounds.run();
    expect(w.live()).toHaveLength(0);
    await w.builtNow();
    expect(w.running()).toEqual({ api: FIRST, web: FIRST });
  });

  it('is nothing when the pull request changes none of them, and it says so', async () => {
    const w = previewsWorld(ALL);
    w.github.shop.open(1, ['docs/readme.md']);
    await w.rounds.run();
    await w.builtNow();
    expect([w.live(), w.github.shop.runs]).toEqual([[], []]);
    expect(w.row().note).toMatch(/changes none of the applications/);
  });

  it('is never the code of another repository', async () => {
    const w = previewsWorld(ALL);
    w.github.shop.open(1, ['api/main.ts'], { fork: true });
    await w.rounds.run();
    await w.builtNow();
    expect([w.live(), w.github.shop.runs]).toEqual([[], []]);
    expect(w.row()).toMatchObject({
      fork: true,
      note: expect.stringMatching(/another repository|fork/i),
    });
  });

  it('is one instance in each stack, never two in one', async () => {
    const w = previewsWorld(ALL);
    const other = {
      ...w.stack,
      id: 'stack-other',
      previews: { ...w.stack.previews },
    };
    await w.stacks.save(other as never);
    await w.apps.save({
      ...w.apps.rows[0],
      id: 'api2',
      stackId: 'stack-other',
    });
    await w.workflows.save({
      applicationId: 'api2',
      githubRepositoryId: '42',
    });
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    await w.builtNow();
    await w.rounds.run();
    expect(w.live().map((i) => [i.stackId, i.originKey])).toEqual([
      [SHOP, previewKey('42', 1)],
      ['stack-other', previewKey('42', 1)],
    ]);
  });
});

describe('commits that follow each other', () => {
  it('never runs one that is no longer the last', async () => {
    const w = previewsWorld(ALL);
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    const two = w.github.shop.push(1, 'two');
    w.github.shop.finish('success', FIRST);
    await w.rounds.run();
    await w.rounds.run();
    expect(w.live()).toHaveLength(0);
    await w.builtNow();
    expect(w.running()).toEqual({ api: two });
  });

  it('lets a build that ends late change nothing', async () => {
    const w = await running();
    const two = w.github.shop.push(1, 'two');
    await w.rounds.run();
    const three = w.github.shop.push(1, 'three');
    await w.rounds.run();
    w.github.shop.finish('success', three);
    await w.rounds.run();
    await w.rounds.run();
    w.settled();
    w.github.shop.finish('success', two);
    await w.rounds.run();
    await w.rounds.run();
    expect(w.running()).toEqual({ api: three });
    expect(w.calls.filter((c) => c.startsWith('update'))).toHaveLength(1);
  });

  it('ends at the last one when pushes come while it is being made and updated', async () => {
    const w = previewsWorld(ALL);
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    await w.builtNow();
    w.live()[0].state = S.PREPARING;
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: FIRST });
    const three = w.github.shop.push(1, 'three');
    await w.rounds.run();
    await w.builtNow();
    w.settled();
    await w.rounds.run();
    expect(w.running()).toEqual({ api: three });
    expect(w.calls.filter((c) => c.startsWith('update'))).toHaveLength(1);
  });

  it('comes back to a commit that was there before', async () => {
    const w = await running();
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    w.settled();
    w.github.shop.push(1, '1-1');
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: FIRST });
  });
});

describe('GitHub that does not answer', () => {
  it('makes, changes and removes nothing, and all goes on once it does', async () => {
    const w = await running();
    const before = [...w.calls];
    w.github.shop.open(2, ['api/main.ts']);
    const two = w.github.shop.push(1, 'two');
    w.github.shop.down = true;
    await w.rounds.run();
    await w.rounds.heard('42', 1);
    w.github.shop.close(1);
    await w.rounds.run();
    expect([w.live().length, w.calls, w.removed]).toEqual([1, before, []]);

    w.github.shop.reopen(1);
    w.github.shop.down = false;
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(2);
    expect(w.running()).toEqual({ api: two });
  });

  it('keeps an instance whose pull request it no longer has', async () => {
    const w = await running();
    w.github.shop.pulls.delete(1);
    await w.rounds.run();
    expect(w.live()).toHaveLength(1);
  });
});

describe('in whose name', () => {
  it.each([
    ['blocked', (w: World) => (w.users.rows[0].blockedAt = new Date())],
    ['removed', (w: World) => w.users.rows.shift()],
    ['no longer allowed', (w: World) => w.allowed.delete(ANNA)],
  ])('nothing is made or updated once they are %s', async (_, gone) => {
    const w = await running();
    gone(w);
    w.github.shop.open(2, ['api/main.ts']);
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(1);
    expect(w.running()).toEqual({ api: FIRST });
    for (const n of [1, 2]) expect(w.row(n).note).toMatch(/no longer/);

    // Letting go needs nobody.
    w.github.shop.close(1);
    await w.rounds.run();
    expect(w.live()).toHaveLength(0);

    // Somebody else takes over.
    w.stack.previews.by = BRUNO;
    await w.rounds.run();
    await w.builtNow();
    expect(w.live().map((i) => i.requestedBy)).toEqual([BRUNO]);
  });
});

describe('limits and failures', () => {
  it('waits for a place without trying, and takes it when there is one', async () => {
    const w = previewsWorld(ALL);
    w.limit.blocked = [
      { code: 'STACK_INSTANCE_LIMIT', message: 'This stack has 3 of 3.' },
    ];
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    await w.rounds.run();
    expect([w.calls, w.github.shop.runs]).toEqual([[], []]);
    expect(w.row().note).toBe('This stack has 3 of 3.');

    w.limit.blocked = [];
    await w.rounds.run();
    expect(w.github.shop.runs).toEqual([]);
    w.row().retryAt = new Date(Date.now() - 1);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(1);
    expect(w.row().note).toBeNull();
  });

  it('serves the oldest pull request first, whatever the order GitHub gives', async () => {
    const w = previewsWorld(ALL);
    for (const number of [3, 1, 2]) w.github.shop.open(number, ['api/main.ts']);
    await w.rounds.run();
    expect(w.rows.rows.map((r) => r.number)).toEqual([1, 2, 3]);
  });

  it('spends no build while the servers of the cluster are not isolated, and comes back to it', async () => {
    const w = previewsWorld(ALL);
    w.places.notReady = instanceNotIsolated();
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    expect([w.github.shop.runs, w.calls]).toEqual([[], []]);
    expect(w.row()).toMatchObject({
      note: instanceNotIsolated().message,
      settledSha: null,
    });
    expect(w.row().retryAt).toBeInstanceOf(Date);
    w.places.notReady = null;
    w.row().retryAt = new Date(0);
    await w.rounds.run();
    expect(w.github.shop.runs).toHaveLength(1);
  });

  it('brings a new commit to an instance that is there, isolated or not', async () => {
    const w = await running();
    w.places.notReady = instanceNotIsolated();
    const two = w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: two });
  });

  it('does not try a commit that could not be built again, only the next one', async () => {
    const w = previewsWorld(ALL);
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    await w.builtNow('failure');
    for (let i = 0; i < 5; i++) await w.rounds.run();
    expect(w.github.shop.runs).toHaveLength(1);
    expect(w.row().note).toMatch(/"api" could not be built from .* See http/);
    const two = w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: two });
  });

  it('does not try an instance that is refused again, only with the next commit', async () => {
    const w = previewsWorld(ALL);
    w.service.refuses = new ConflictException({
      code: 'STACK_COPY_REFUSED',
      message: 'STRIPE_KEY has no value.',
    });
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    await w.builtNow();
    for (let i = 0; i < 5; i++) await w.rounds.run();
    expect(w.calls).toHaveLength(1);
    expect(w.row().note).toBe('STRIPE_KEY has no value.');
    w.service.refuses = null;
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(1);
  });

  it('leaves one that failed as it is, until the next commit', async () => {
    const w = await running();
    w.live()[0].state = S.FAILED;
    for (let i = 0; i < 3; i++) await w.rounds.run();
    expect(w.calls).toHaveLength(1);
    const two = w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: two });
  });

  it('never starts one whose data may be half changed again, until a person says it is good', async () => {
    const w = await running();
    w.live()[0].state = S.NEEDS_CHECK;
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    const three = w.github.shop.push(1, 'three');
    await w.rounds.run();
    await w.builtNow();
    expect(w.calls).toHaveLength(1);
    expect(w.row().note).toMatch(/half changed/);
    w.live()[0].state = S.READY;
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: three });
  });
});

describe('one whose data a person looked at', () => {
  /** Its last commit left the data in doubt, and the correction waits. */
  async function inDoubt() {
    const w = await running();
    const live = w.live()[0];
    live.state = S.NEEDS_CHECK;
    const fixed = w.github.shop.push(1, 'fixed');
    await w.rounds.run();
    expect(w.row().publicNote).toBe(DATA_IN_DOUBT);
    const ask = async (vouched: number | null) => {
      const [repository] = await w.pullRequests.repositoriesOf(
        w.apps.rows.map((app) => app.id),
      );
      const facts = await w.pullRequests.find(repository.applicationIds[0], 1);
      await w.previews.ask(w.stack, repository, facts, ANNA, vouched);
      await w.rounds.run();
      await w.builtNow();
    };
    return { w, live, fixed, ask };
  }

  it('gets the correction, once that person says it is good', async () => {
    const { w, live, fixed, ask } = await inDoubt();
    await ask(live.generation);
    expect(w.running()).toEqual({ api: fixed });
    expect(w.row()).toMatchObject({ vouchedGeneration: null, note: null });
  });

  it('gets nothing when they only ask for it', async () => {
    const { w, ask } = await inDoubt();
    await ask(null);
    expect(w.calls).toHaveLength(1);
    expect(w.row().publicNote).toBe(DATA_IN_DOUBT);
  });

  it('gets nothing on their word of before something else ran on it', async () => {
    const { w, live, ask } = await inDoubt();
    const seen = live.generation;
    live.generation += 1;
    await ask(seen);
    expect(w.calls).toHaveLength(1);
    expect(w.row().publicNote).toBe(DATA_IN_DOUBT);
  });

  it('gets nothing on their word when something ran on it while it was built', async () => {
    const { w, live } = await inDoubt();
    const [repository] = await w.pullRequests.repositoriesOf(
      w.apps.rows.map((app) => app.id),
    );
    const facts = await w.pullRequests.find(repository.applicationIds[0], 1);
    await w.previews.ask(w.stack, repository, facts, ANNA, live.generation);
    await w.rounds.run();
    live.generation += 1;
    await w.builtNow();
    expect(w.calls).toHaveLength(1);
    expect(w.row().publicNote).toBe(DATA_IN_DOUBT);
  });

  it('needs their word again when the correction leaves it in doubt too', async () => {
    const { w, live, ask } = await inDoubt();
    await ask(live.generation);
    w.live()[0].state = S.NEEDS_CHECK;
    w.github.shop.push(1, 'another');
    await w.rounds.run();
    await w.builtNow();
    expect(w.calls).toHaveLength(2);
    expect(w.row().publicNote).toBe(DATA_IN_DOUBT);
  });
});

describe('one that is asleep', () => {
  it('builds nothing for a commit until it is awake, and then takes the last one', async () => {
    const w = await running();
    w.live()[0].state = S.ASLEEP;
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    const three = w.github.shop.push(1, 'three');
    await w.rounds.run();
    await w.builtNow();
    expect(w.calls).toHaveLength(1);
    expect(w.row().note).toMatch(/asleep/);
    w.live()[0].state = S.READY;
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: three });
  });
});

describe('one that holds data of the original', () => {
  const holding = async () => {
    const w = await running();
    w.live()[0].realData = { by: ANNA } as never;
    const updates = () => w.calls.filter((c) => c.startsWith('update'));
    const ask = async (seen: 'now' | 'before') => {
      const [shop] = await w.pullRequests.repositoriesOf(['api', 'web']);
      const facts = await w.pullRequests.find('api', 1);
      await w.previews.ask(w.stack, shop, facts, BRUNO);
      if (seen === 'before') w.github.shop.push(1, 'three');
      await w.rounds.run();
      await w.builtNow();
      await w.rounds.run();
    };
    return { w, updates, ask };
  };

  it('takes no commit by itself, and says why only in Flui', async () => {
    const { w, updates, ask } = await holding();
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    await w.rounds.run();
    expect(updates()).toEqual([]);
    expect(w.row().note).toMatch(/data of the original/);
    expect(w.row().publicNote).toBe('The reason is in Flui.');
    await ask('now');
    expect(updates()).toEqual([expect.stringContaining(BRUNO)]);
  });

  it('takes the commit that was asked for, not one that came after', async () => {
    const { w, updates, ask } = await holding();
    w.github.shop.push(1, 'two');
    await ask('before');
    expect(updates()).toEqual([]);
    expect(w.row()).toMatchObject({ wantedAs: null });
  });
});

describe('one that is asleep and asked for again', () => {
  const ask = async (w: Awaited<ReturnType<typeof running>>) => {
    const [shop] = await w.pullRequests.repositoriesOf(['api', 'web']);
    await w.previews.ask(
      w.stack,
      shop,
      await w.pullRequests.find('api', 1),
      BRUNO,
    );
    await w.rounds.run();
  };

  it('is left asleep when it has the last commit, and none is made after it', async () => {
    const w = await running();
    w.live()[0].state = S.ASLEEP;
    await ask(w);
    expect(w.woken).toEqual([]);
    expect(w.row()).toMatchObject({ note: null, wantedAs: null });
    w.goes(w.live()[0].id);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(0);
  });

  it('wakes up for a newer commit, but not again right after it could not', async () => {
    const w = await running();
    w.live()[0].state = S.ASLEEP;
    w.github.shop.push(1, 'two');
    await ask(w);
    expect(w.woken).toEqual([w.live()[0].id]);
    w.live()[0].asleep = {
      since: '',
      by: 'idle',
      copies: {},
      gaveUpAt: new Date().toISOString(),
    };
    await w.rounds.run();
    expect(w.woken).toHaveLength(1);
    expect(w.row().note).toMatch(/asleep/);
  });
});

describe('one a person removed', () => {
  it('does not come back by itself, and does with the next commit', async () => {
    const w = await running();
    w.goes(w.live()[0].id);
    for (let i = 0; i < 4; i++) await w.rounds.run();
    await w.rounds.heard('42', 1);
    expect(w.live()).toHaveLength(0);
    const two = w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: two });
  });

  it('does not come back either when it was being brought to a new commit', async () => {
    const w = await running();
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    w.goes(w.live()[0].id);
    await w.builtNow();
    await w.rounds.run();
    expect(w.live()).toHaveLength(0);
  });

  it('comes back when it is asked for, in the name of who asks, with everything off', async () => {
    const w = await running();
    w.goes(w.live()[0].id);
    w.stack.previews = null;
    const [shop] = await w.pullRequests.repositoriesOf(['api', 'web']);
    const facts = await w.pullRequests.find('api', 1);
    await w.previews.ask(w.stack, shop, facts, BRUNO);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live().map((i) => i.requestedBy)).toEqual([BRUNO]);
    const before = w.github.shop.asked.length;
    await w.rounds.run();
    expect(w.github.shop.asked).toHaveLength(before);
  });
});

describe('two at once', () => {
  it('make one instance and one build', async () => {
    const w = previewsWorld(ALL);
    const second = w.copy();
    w.github.shop.open(1, ['api/main.ts']);
    const both = () =>
      Promise.all([
        w.rounds.run(),
        second.rounds.run(),
        w.rounds.heard('42', 1),
        second.rounds.heard('42', 1),
      ]);
    await both();
    w.github.shop.finish();
    await both();
    await both();
    expect(w.github.shop.runs).toHaveLength(1);
    expect(w.calls).toHaveLength(1);
    expect(w.rows.rows).toHaveLength(1);
    expect(w.rows.rows[0].lockToken).toBeNull();
  });

  it('let the one that read GitHub before change nothing', async () => {
    const w = await running();
    const [shop] = await w.pullRequests.repositoriesOf(['api', 'web']);
    const old = await w.pullRequests.find('api', 1);
    const two = w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    w.settled();
    await w.previews.follow(w.stack, shop, old);
    await w.previews.follow(w.stack, shop, { ...old, open: false });
    expect(w.running()).toEqual({ api: two });
    expect(w.removed).toEqual([]);
    expect(w.row().headSha).toBe(two);
  });
});

describe('events that never come, or come badly', () => {
  it('closing is noticed without one', async () => {
    const w = await running();
    w.github.shop.close(1);
    await w.rounds.run();
    expect(w.live()).toHaveLength(0);
    expect(w.row()).toMatchObject({ open: false, note: null });
  });

  it('come twice, late, and of a repository nobody follows', async () => {
    const w = await running();
    w.github.shop.close(1);
    await w.rounds.heard('42', 1);
    await w.rounds.heard('42', 1);
    // "opened", which GitHub sent before and arrives now.
    await w.rounds.heard('42', 1);
    expect(w.removed).toHaveLength(1);
    expect(w.live()).toHaveLength(0);
    const before = w.github.shop.asked.length;
    await w.rounds.heard('999', 1);
    expect(w.github.shop.asked).toHaveLength(before);
    expect(w.rows.rows).toHaveLength(1);
  });

  it('reopened gives the same key, with a new instance', async () => {
    const w = await running();
    const [first] = w.live();
    w.github.shop.close(1);
    await w.rounds.run();
    w.github.shop.reopen(1);
    await w.rounds.run();
    await w.builtNow();
    const [again] = w.live();
    expect(again.id).not.toBe(first.id);
    expect([again.originKey, again.clusterId]).toEqual([
      first.originKey,
      CLUSTER,
    ]);
  });
});

describe('what the flui.yaml of the commit sets for previews', () => {
  it('is waited for when GitHub does not say, and never taken for nothing', async () => {
    const w = previewsWorld(ALL);
    w.says('api', { LOG_LEVEL: 'debug' });
    w.github.shop.open(1, ['api/main.ts']);
    w.github.shop.fails.set('repos.getContent', 500);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(0);
    expect(w.row().note).toMatch(/GitHub did not answer/);
    w.github.shop.fails.clear();
    await w.rounds.run();
    await w.builtNow();
    expect((w.live()[0] as any).answers).toMatchObject({
      api: { LOG_LEVEL: { use: 'value', value: 'debug' } },
    });
  });

  it('is said to be left out when the file cannot be read', async () => {
    const w = previewsWorld(ALL);
    w.says('api', {}, { text: 'kind: Application\nnot: valid' });
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(1);
    expect(w.row().note).toMatch(/api\/flui\.yaml.*left out/s);
    w.settled();
    await w.rounds.run();
    expect(w.row().note).toMatch(/left out/);
  });

  it('is tried on the copy before anything is built', async () => {
    const w = previewsWorld(ALL);
    w.says('api', { PREVIEW_MODE: '1' });
    w.rehearsal.refused = [
      { component: 'api', field: 'variable X', reason: 'It cannot be read.' },
    ];
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    expect([w.github.shop.runs, w.calls]).toEqual([[], []]);
    expect(w.row().note).toMatch(/It cannot be read/);
    expect(w.rehearsal.asked).toEqual([
      { api: { PREVIEW_MODE: { use: 'value', value: '1', adds: true } } },
    ]);
  });

  it('is not put into an instance that runs already, and it says so', async () => {
    const w = await running();
    await w.apps.save({
      ...w.apps.rows[0],
      id: 'api-copy',
      stackInstanceId: w.live()[0].id,
      env: [{ name: 'LOG_LEVEL', value: 'info' }],
    } as never);
    const two = w.github.shop.push(1, 'two');
    w.says('api', { LOG_LEVEL: 'debug', NEW_FLAG: '1' }, { commit: two });
    await w.rounds.run();
    await w.builtNow();
    w.settled();
    await w.rounds.run();
    expect(w.running()).toEqual({ api: two });
    expect(w.row().note).toMatch(/NEW_FLAG of "api"/);
    expect(w.row().note).not.toMatch(/LOG_LEVEL/);
  });
});

describe('settings that change while GitHub is asked', () => {
  const offMeanwhile = (w: World, over: object) => {
    const { find } = w.pullRequests;
    const before = w.stacks.rows[0];
    w.pullRequests.find = async (...asked) => {
      w.stacks.rows[0] = {
        ...before,
        previews: { ...before.previews, ...over },
      };
      return find.apply(w.pullRequests, asked);
    };
  };
  const OFF = { create: false, update: false, remove: false, recreate: false };

  it('removes nothing once it is off', async () => {
    const w = await running();
    w.github.shop.close(1);
    offMeanwhile(w, OFF);
    await w.rounds.run();
    expect(w.removed).toEqual([]);
  });

  it.each([
    ['turned off', (w: World) => w.stacks.rows[0].previews, OFF],
    ['deleted', (w: World) => w.stacks.rows[0], { deletedAt: new Date() }],
  ])('makes nothing for a stack %s after the last look', async (_, at, set) => {
    const w = previewsWorld(ALL);
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    w.github.shop.finish();
    const { stands } = w.builds;
    w.builds.stands = async (...asked) => {
      w.stacks.rows[0] = {
        ...w.stacks.rows[0],
        previews: { ...w.stacks.rows[0].previews },
      };
      Object.assign(at(w), set);
      return stands.apply(w.builds, asked);
    };
    await w.rounds.run();
    await w.rounds.run();
    expect(w.calls).toEqual([]);
  });

  it('updates nothing once it is off', async () => {
    const w = await running();
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    w.github.shop.finish();
    offMeanwhile(w, OFF);
    const { stands } = w.builds;
    w.builds.stands = async (...asked) => {
      w.stacks.rows[0] = {
        ...w.stacks.rows[0],
        previews: { ...w.stacks.rows[0].previews, ...OFF },
      };
      return stands.apply(w.builds, asked);
    };
    await w.rounds.run();
    await w.rounds.run();
    expect(w.calls).toHaveLength(1);
  });
});

describe('a workflow that is only proposed', () => {
  it('is waited for, and builds by itself once it is there', async () => {
    const w = previewsWorld(ALL);
    w.github.shop.open(1, ['api/main.ts']);
    w.github.shop.fails.set('actions.dispatch', 404);
    await w.rounds.run();
    await w.rounds.run();
    expect(w.row()).toMatchObject({
      note: expect.stringMatching(/no preview workflow/),
      settledSha: null,
      retryAt: expect.any(Date),
    });
    expect(w.buildRows.rows).toEqual([]);
    w.github.shop.fails.clear();
    w.row().retryAt = new Date(Date.now() - 1);
    await w.rounds.run();
    await w.builtNow();
    expect(w.live()).toHaveLength(1);
  });

  it('gets no instance of its own', async () => {
    const w = previewsWorld(ALL);
    w.github.shop.open(9, ['.github/workflows/preview-flui-api.yml'], {
      branch: 'flui/preview-workflow-1a2b3c4',
    });
    w.apps.rows[0].sourceConfig.subPath = undefined;
    await w.rounds.run();
    await w.builtNow();
    expect([w.rows.rows, w.github.shop.runs]).toEqual([[], []]);
  });
});

describe('a person who asks while a round is at it', () => {
  it('is not forgotten', async () => {
    const w = previewsWorld(ALL);
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    w.github.shop.finish('failure');
    const [shop] = await w.pullRequests.repositoriesOf(['api', 'web']);
    const facts = await w.pullRequests.find('api', 1);
    const { get } = w.builds;
    let asked = false;
    w.builds.get = async (id) => {
      const build = await get.call(w.builds, id);
      if (build.status === 'failed' && !asked && w.row().lockToken) {
        asked = true;
        await w.previews.ask(w.stack, shop, facts, BRUNO);
      }
      return build;
    };
    await w.rounds.run();
    await w.rounds.run();
    expect(asked).toBe(true);
    await w.builtNow();
    expect(w.live().map((i) => i.requestedBy)).toEqual([BRUNO]);
  });
});

describe('the first commit of a pull request, when its instance stops half way', () => {
  const stopped = async (settings = ALL) => {
    const w = previewsWorld(settings);
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    await w.builtNow();
    Object.assign(w.live()[0], {
      state: S.NEEDS_CHECK,
      data: { neverReady: true, runs: [] },
    });
    return w;
  };

  it('starts over with the next one, on new data', async () => {
    const w = await stopped();
    await w.rounds.run();
    expect(w.calls).toHaveLength(1);
    const two = w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: two });
    expect(w.live()[0].dataWanted).toMatchObject({ again: { from: 'empty' } });
  });

  it('stays as it is when somebody vouched for its data since', async () => {
    const w = await stopped();
    w.live()[0].dataWanted = { checked: 2 };
    w.github.shop.push(1, 'two');
    await w.rounds.run();
    await w.builtNow();
    expect(w.running()).toEqual({ api: FIRST });
    expect(w.row().note).toMatch(/half changed/);
  });
});

it('asks nothing about a closed one that stays, until it may be removed', async () => {
  const w = await running({ ...ALL, remove: false });
  w.github.shop.close(1);
  await w.rounds.run();
  const before = w.github.shop.asked.length;
  await w.rounds.run();
  expect(w.github.shop.asked.slice(before)).not.toContain('pulls.get');
  w.stack.previews.remove = true;
  await w.rounds.run();
  expect(w.live()).toHaveLength(0);
});

type World = ReturnType<typeof previewsWorld>;
