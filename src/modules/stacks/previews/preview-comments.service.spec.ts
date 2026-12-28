jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { shaOf } from '../../preview-builds/testing/fake-github';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { SHOP, previewsWorld } from '../testing/previews-world';
import { markOf } from './preview-comment.core';
import { StackPreviewSettings } from './stack-previews.core';

const ALL = {
  create: true,
  update: true,
  remove: true,
  recreate: true,
  comment: true,
};
const world = (settings: Partial<StackPreviewSettings> = ALL) => {
  const w = previewsWorld(settings);
  w.github.shop.open(1, ['api/main.ts']);
  const { comments, statuses, asked } = w.github.shop;
  const said = () => comments.map((c) => c.body).join('\n----\n');
  const wrote = () => asked.filter((a) => /(?:^issues)|status/.test(a));
  const ready = async () => {
    await w.rounds.run();
    await w.builtNow();
    w.settled();
    await w.rounds.run();
  };
  return { ...w, comments, statuses, said, wrote, ready };
};

describe('the comment of Flui on a pull request', () => {
  it('is one, and follows the instance from the build to the end', async () => {
    const w = world();
    await w.rounds.run();
    expect(w.said()).toMatch(/building `[0-9a-f]{7}`/);
    await w.builtNow();
    expect(w.said()).toMatch(/preparing/);
    w.settled();
    await w.rounds.run();
    expect(w.said()).toContain(markOf(SHOP));
    expect(w.said()).toMatch(/ready at `[0-9a-f]{7}`/);
    expect(w.said()).toMatch(/after signing in.*https:\/\/api\.test/s);
    expect(w.said()).toMatch(/goes away by itself on 2027-01-31 18:00 UTC/);
    w.github.shop.close(1);
    await w.rounds.run();
    expect(w.said()).toMatch(/closed, and nothing of it runs/);
    expect(w.comments).toHaveLength(1);
    expect(w.statuses.map((s) => s.state)).toEqual([
      'pending',
      'pending',
      'success',
    ]);
  });

  it('is written only when there is something new to say', async () => {
    const w = world();
    await w.ready();
    const before = w.wrote().length;
    for (let i = 0; i < 3; i++) await w.rounds.run();
    expect(w.wrote()).toHaveLength(before);
  });

  it('is never there with it off, from a fork, or where nothing is made', async () => {
    const off = world({ ...ALL, comment: false });
    await off.ready();
    const w = world();
    w.github.shop.open(1, ['api/main.ts'], { fork: true });
    w.github.shop.open(2, ['docs/readme.md']);
    w.github.shop.open(3, ['api/a.ts'], { createdAt: '2020-01-01T00:00:00Z' });
    await w.ready();
    expect([off.wrote(), w.wrote()]).toEqual([[], []]);
  });

  it('is there for one a person asked for, with nothing else on', async () => {
    const w = world({ comment: true });
    const [shop] = await w.pullRequests.repositoriesOf(['api', 'web']);
    const facts = await w.pullRequests.find('api', 1);
    await w.previews.ask(
      w.stack,
      shop,
      facts,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    await w.ready();
    expect(w.said()).toMatch(/ready at/);
  });

  it('says why it stopped in words for anybody, and what to do', async () => {
    const w = world();
    await w.rounds.run();
    await w.builtNow('failure');
    expect(w.said()).toMatch(/`api` could not be built.*actions\/runs/s);
    expect(w.said()).toMatch(/flui stack preview show shop.*new commit/s);
    expect(w.statuses.at(-1).state).toBe('failure');

    const full = world();
    full.limit.blocked = [
      {
        code: 'STACK_INSTANCE_LIMIT',
        message: 'The project "Secret merger" has 5 of 5.',
      },
    ];
    await full.rounds.run();
    expect(full.said()).toMatch(/as many temporary instances/);
    expect(full.said()).not.toMatch(/Secret merger/);
  });

  it.each([
    [S.FAILED, 'did not start'],
    [S.NEEDS_CHECK, 'stopped half way'],
  ])('keeps the error of one that is %s to Flui', async (state, words) => {
    const w = world();
    await w.ready();
    Object.assign(w.live()[0], { state, lastError: 'password hunter2' });
    await w.rounds.run();
    expect(w.said()).toContain(words);
    expect(w.said()).not.toContain('hunter2');
  });

  it('says how one that sleeps is woken, which a visit does only after a sign-in', async () => {
    const w = world();
    await w.ready();
    const [live] = w.live();
    Object.assign(live, { state: S.ASLEEP, asleep: { by: 'idle' } });
    await w.rounds.run();
    expect(w.said()).toContain('It wakes up when it is opened');
    live.settings = { signIn: false };
    await w.rounds.run();
    expect(w.said()).not.toContain('It wakes up when it is opened');
    expect(w.said()).toMatch(
      /Opening it does not wake it.*flui stack instance wake.*new commit/s,
    );
  });

  it('does not let the name of a stack mention anybody', async () => {
    const w = world();
    w.stack.name = 'x` @everyone <!-- `';
    await w.rounds.run();
    expect(w.said()).toContain('preview of `x @everyone <!--`');
  });
});

describe('GitHub that does not take the comment', () => {
  it('is tried again without a second one, also when only the answer was lost', async () => {
    const w = world();
    w.github.shop.fails.set('issues.create', 500);
    await w.rounds.run();
    expect(w.github.shop.runs).toHaveLength(1);
    expect(w.comments).toEqual([]);
    w.github.shop.fails.clear();
    const { comment } = w.githubService;
    w.githubService.comment = async (...asked) => {
      await comment.apply(w.githubService, asked);
      throw new Error('socket hang up');
    };
    await w.rounds.run();
    expect(w.comments).toHaveLength(1);
    w.githubService.comment = comment;
    await w.ready();
    expect(w.comments).toHaveLength(1);
    expect(w.said()).toMatch(/ready at/);
  });

  it('is never written over what somebody else said, with its mark in it or not', async () => {
    const w = world();
    const others = [
      { id: 1, number: 1, body: `${markOf(SHOP)} mine`, by: 'stranger' },
      { id: 2, number: 1, body: `> ${markOf(SHOP)}\n\nThanks` },
    ];
    w.comments.push(...others.map((c) => ({ ...c })));
    await w.ready();
    expect(w.comments.slice(0, 2)).toEqual(others);
    expect(w.comments).toHaveLength(3);
    expect(w.comments[2].body).toMatch(/ready at/);
  });

  it('is told of the end of a pull request later on', async () => {
    const w = world();
    await w.ready();
    w.github.shop.fails.set('issues.update', 500);
    w.github.shop.close(1);
    await w.rounds.run();
    expect(w.live()).toHaveLength(0);
    w.github.shop.fails.clear();
    await w.rounds.run();
    expect(w.said()).toMatch(/closed/);
    const before = w.github.shop.asked.length;
    await w.rounds.run();
    expect(w.github.shop.asked.slice(before)).toEqual([
      'repos.get',
      'pulls.list',
    ]);
  });

  it('leaves one that somebody deleted deleted', async () => {
    const w = world();
    await w.ready();
    w.comments.length = 0;
    w.github.shop.push(1, 'two');
    await w.ready();
    expect(w.running()).toEqual({ api: shaOf('two') });
    expect(w.comments).toEqual([]);
  });

  it('makes the instance all the same without the permissions', async () => {
    const w = world();
    w.github.shop.fails.set('repos.status', 403);
    await w.ready();
    expect(w.live()).toHaveLength(1);
    expect(w.said()).toMatch(/ready at/);
    expect(w.row().comment.refused).toEqual(['status']);
    w.github.shop.fails.set('issues.update', 403);
    w.github.shop.push(1, 'two');
    await w.ready();
    expect(w.running()).toEqual({ api: shaOf('two') });
    expect(w.row()).toMatchObject({
      note: null,
      comment: { refused: ['comment', 'status'] },
    });
  });
});
