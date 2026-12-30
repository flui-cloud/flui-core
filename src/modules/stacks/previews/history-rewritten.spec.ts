jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { BRUNO, previewsWorld } from '../testing/previews-world';
import { StackPreviewSettings, turnsPreviewsOn } from './stack-previews.core';

const ALL = {
  create: true,
  update: true,
  remove: true,
  recreate: true,
  comment: true,
};
const ANEW: Partial<StackPreviewSettings> = { ...ALL, onForcePush: 'recreate' };

async function running(settings: Partial<StackPreviewSettings>) {
  const w = previewsWorld(settings);
  w.github.shop.open(1, ['api/main.ts']);
  await w.rounds.run();
  await w.builtNow();
  w.settled();
  await w.rounds.run();
  w.calls.length = 0;
  const { shop } = w.github;
  shop.asked.length = 0;
  const built = async (sha: string) => {
    await w.rounds.run();
    await w.builtNow();
    return sha;
  };
  /** A person looked at the commit and wants it there. */
  const asked = async (vouched: number | null = null) => {
    const [repository] = await w.pullRequests.repositoriesOf(['api', 'web']);
    const facts = await w.pullRequests.find('api', 1);
    await w.previews.ask(w.stack, repository, facts, BRUNO, vouched);
    await built('');
  };
  return {
    ...w,
    shop,
    built,
    asked,
    compared: () => shop.asked.filter((a) => a.startsWith('repos.compare')),
    withNewData: () => w.calls.filter((c) => c.endsWith('with new data')),
  };
}

describe('a pull request whose history was rewritten', () => {
  it('keeps the data unless the stack says otherwise, and GitHub is not asked', async () => {
    for (const settings of [ALL, { ...ALL, onForcePush: 'keep' as const }]) {
      const w = await running(settings);
      const two = await w.built(w.shop.forcePush(1, 'two'));
      expect(w.running()).toEqual({ api: two });
      expect(w.withNewData()).toEqual([]);
      expect(w.compared()).toEqual([]);
      expect(w.row().note).toBeNull();
    }
  });

  it('gets new data when the stack says so, once, and is told', async () => {
    const w = await running(ANEW);
    const two = await w.built(w.shop.forcePush(1, 'two'));
    expect(w.running()).toEqual({ api: two });
    expect(w.withNewData()).toHaveLength(1);
    expect(w.row().note).toContain('thrown away and made again');
    w.settled();
    await w.rounds.run();
    await w.rounds.run();
    expect(w.calls).toHaveLength(1);
  });

  it('keeps data somebody looked at and found good, whatever the stack says', async () => {
    const w = await running({ ...ANEW, update: false });
    const [live] = w.live();
    live.state = S.NEEDS_CHECK;
    const two = w.shop.forcePush(1, 'two');
    await w.asked(live.generation);
    expect(w.running()).toEqual({ api: two });
    expect(w.withNewData()).toEqual([]);
    expect(w.row().note).toBeNull();
  });

  it('is not one that only has a commit more', async () => {
    const w = await running(ANEW);
    const two = await w.built(w.shop.push(1, 'two'));
    expect(w.running()).toEqual({ api: two });
    expect(w.withNewData()).toEqual([]);
    expect(w.row().note).toBeNull();
  });

  it('is asked of GitHub once for the same two commits', async () => {
    const w = await running(ANEW);
    w.shop.push(1, 'two');
    await w.rounds.run();
    await w.rounds.run();
    await w.builtNow();
    expect(w.compared()).toHaveLength(1);
  });

  it.each([
    ['cannot find the commits', 404],
    ['does not answer', 503],
  ])('keeps the data when GitHub %s, and says why', async (_what, status) => {
    const w = await running(ANEW);
    w.shop.fails.set('repos.compare', status);
    const two = await w.built(w.shop.forcePush(1, 'two'));
    expect(w.running()).toEqual({ api: two });
    expect(w.withNewData()).toEqual([]);
    expect(w.row().note).toContain('Its data was kept, because');
  });

  it('is one that went back to an earlier commit', async () => {
    const w = await running(ANEW);
    w.shop.compared = { status: 'behind' };
    await w.built(w.shop.forcePush(1, 'two'));
    expect(w.withNewData()).toHaveLength(1);
  });

  it.each([[{ status: 'unknown' }], [{ status: '' }], [{}]])(
    'keeps the data when GitHub answers %j, and says why',
    async (compared) => {
      const w = await running(ANEW);
      w.shop.compared = compared;
      const two = await w.built(w.shop.forcePush(1, 'two'));
      expect(w.running()).toEqual({ api: two });
      expect(w.withNewData()).toEqual([]);
      expect(w.row().note).toContain('Its data was kept, because');
    },
  );

  it('keeps data of the original, and says so', async () => {
    const w = await running(ANEW);
    w.live()[0].realData = { by: 'u', generation: 1 } as never;
    const two = await w.built(w.shop.forcePush(1, 'two'));
    expect(w.calls).toEqual([]);
    expect(w.row().note).toContain('holds data of the original');
    await w.asked();
    expect(w.running()).toEqual({ api: two });
    expect(w.withNewData()).toEqual([]);
    expect(w.row().note).toContain('so its data was kept');
  });

  describe('over data that may be half changed', () => {
    const inDoubt = async (settings: Partial<StackPreviewSettings>) => {
      const w = await running(settings);
      w.live()[0].state = S.NEEDS_CHECK;
      const before = w.running();
      return { ...w, before };
    };

    it('goes on only with that choice', async () => {
      const w = await inDoubt(ANEW);
      const two = await w.built(w.shop.forcePush(1, 'two'));
      expect(w.running()).toEqual({ api: two });
      expect(w.withNewData()).toHaveLength(1);
      const kept = await inDoubt(ALL);
      await kept.built(kept.shop.forcePush(1, 'two'));
      expect(kept.running()).toEqual(kept.before);
      expect(kept.calls).toEqual([]);
    });

    it('stays as it is for a commit more, and with data of the original', async () => {
      const w = await inDoubt(ANEW);
      await w.built(w.shop.push(1, 'two'));
      expect(w.calls).toEqual([]);
      expect(w.row().note).toContain('half changed');
      const real = await inDoubt(ANEW);
      real.live()[0].realData = { by: 'u', generation: 1 } as never;
      await real.built(real.shop.forcePush(1, 'two'));
      await real.asked();
      expect(real.calls).toEqual([]);
      expect(real.row().note).toMatch(/data was kept.*half changed/s);
    });

    it('waits while GitHub cannot say, and looks again', async () => {
      const w = await inDoubt(ANEW);
      w.shop.fails.set('repos.compare', 503);
      const two = await w.built(w.shop.forcePush(1, 'two'));
      expect(w.running()).toEqual(w.before);
      expect(w.row().note).toMatch(/could not find out.*half changed/s);
      expect(w.row().retryAt.getTime()).toBeGreaterThan(Date.now());
      w.shop.fails.clear();
      w.row().retryAt = new Date(0);
      await w.built(two);
      expect(w.running()).toEqual({ api: two });
      expect(w.withNewData()).toHaveLength(1);
    });
  });

  it('is a choice an agent asks a person about', () => {
    expect(turnsPreviewsOn({ onForcePush: 'recreate' })).toBe(true);
    expect(turnsPreviewsOn({ onForcePush: 1 })).toBe(true);
    expect(turnsPreviewsOn({ onForcePush: 'keep' })).toBe(false);
  });
});

describe('the instance a pull request gets from its stack', () => {
  it('says in the comment who can open it', async () => {
    const w = await running(ALL);
    const [comment] = w.shop.comments;
    expect(comment.body).toContain('after signing in to Flui');
    w.live()[0].settings = { signIn: false };
    await w.rounds.run();
    expect(comment.body).toContain('Anybody who has an address can');
    w.live()[0].realData = { by: 'u', generation: 1 } as never;
    await w.rounds.run();
    expect(comment.body).toContain('after signing in to Flui');
  });

  it('keeps what does not hold for it in the note', async () => {
    const w = previewsWorld(ALL);
    w.service.notes = ['Because it is so.'];
    w.github.shop.open(1, ['api/main.ts']);
    await w.rounds.run();
    await w.builtNow();
    expect(w.row().note).toContain('Because it is so.');
  });

  it('ends when the previews say, else as its stack does', async () => {
    const ends = async (settings: Partial<StackPreviewSettings>) => {
      const w = previewsWorld(settings);
      w.github.shop.open(1, ['api/main.ts']);
      await w.rounds.run();
      await w.builtNow();
      return hoursTo((w.live()[0] as { expiresAt?: Date }).expiresAt);
    };
    expect(await ends({ ...ALL, hours: 5 })).toBe(5);
    expect(await ends(ALL)).not.toBe(5);
  });
});

const hoursTo = (at?: Date) =>
  at ? Math.round((at.getTime() - Date.now()) / 3_600_000) : null;
