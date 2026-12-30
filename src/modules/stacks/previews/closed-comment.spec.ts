jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { previewsWorld } from '../testing/previews-world';
import { PREVIEWS_OFF } from './stack-previews.core';

const HOUR = 3_600_000;
const DAY = {
  create: true,
  update: true,
  remove: true,
  comment: true,
  removeAfterHours: 24,
};
type World = Awaited<ReturnType<typeof closed>>;

/** Pull request #1, closed an hour ago, whose comment says that its instance waits. */
async function closed() {
  const w = previewsWorld(DAY);
  w.github.shop.open(1, ['api/main.ts']);
  await w.rounds.run();
  await w.builtNow();
  w.settled();
  await w.rounds.run();
  w.github.shop.close(1, new Date(Date.now() - HOUR).toISOString());
  await w.rounds.run();
  const said = () => w.github.shop.comments.map((c) => c.body).join('\n');
  expect(said()).toContain('Reopen the pull request before then');
  const asked = (what: string) =>
    w.github.shop.asked.filter((a) => a === what).length;
  const [instance] = w.live();
  return { ...w, said, asked, instance };
}

const leave = ({ workflows }: World, repository: string) => {
  const others = workflows.rows.filter(
    (r) => r.githubRepositoryId !== repository,
  );
  workflows.rows.splice(0, workflows.rows.length, ...others);
};
const set = (w: World, over: object) =>
  (w.stack.previews = { ...w.stack.previews, ...over });

const NOTHING_REMOVES_IT: Array<[string, (w: World) => unknown]> = [
  ['removing was turned off', (w) => set(w, { remove: false })],
  ['everything was turned off', (w) => set(w, PREVIEWS_OFF)],
  [
    'removing and comments were turned off',
    (w) => set(w, { remove: false, comment: false }),
  ],
  ['previews were taken out of its repository', (w) => leave(w, '42')],
  [
    'they were taken out of the only one',
    (w) => (leave(w, '42'), leave(w, '43')),
  ],
];

describe('what is written on a closed pull request', () => {
  it.each(NOTHING_REMOVES_IT)(
    'says when its instance really goes after %s',
    async (_, change) => {
      const w = await closed();
      change(w);
      await w.rounds.run();
      expect(w.said()).not.toContain('Reopen');
      expect(w.said()).toContain('by itself on 2027-01-31 18:00 UTC, with');
      const before = w.asked('issues.update');
      await w.rounds.run();
      expect(w.asked('issues.update')).toBe(before);
    },
  );

  it.each([
    ['nothing else changed', () => undefined],
    ...NOTHING_REMOVES_IT,
  ] as typeof NOTHING_REMOVES_IT)(
    'says that nothing runs once somebody removed it, when %s',
    async (_, change) => {
      const w = await closed();
      change(w);
      await w.rounds.run();
      w.goes(w.instance.id);
      await w.rounds.run();
      expect(w.said()).toContain('closed, and nothing of it runs');
      expect(w.said()).not.toMatch(/Reopen|goes away/);
      expect(w.row().comment).toEqual({
        id: expect.any(Number),
        said: expect.any(String),
        refused: [],
      });
    },
  );

  it('follows the end of its instance when that is moved', async () => {
    const w = await closed();
    set(w, { remove: false });
    await w.rounds.run();
    w.instance.expiresAt = new Date('2027-03-01T09:00:00Z');
    await w.rounds.run();
    expect(w.said()).toContain('by itself on 2027-03-01 09:00 UTC');
  });

  it('is put right once GitHub answers again, and given up after a day', async () => {
    const w = await closed();
    set(w, PREVIEWS_OFF);
    w.github.shop.down = true;
    await w.rounds.run();
    expect(w.said()).toContain('Reopen');
    w.github.shop.down = false;
    await w.rounds.run();
    expect(w.said()).not.toContain('Reopen');

    w.goes(w.instance.id);
    w.github.shop.down = true;
    await w.rounds.run();
    expect(w.row().comment).toMatchObject({ due: true });
    w.row().comment.since = new Date(Date.now() - 25 * HOUR).toISOString();
    await w.rounds.run();
    const before = w.github.shop.asked.length;
    await w.rounds.run();
    expect(w.github.shop.asked).toHaveLength(before);
  });

  it('is left alone where Flui no longer reaches the repository', async () => {
    const w = await closed();
    leave(w, '42');
    for (const app of w.apps.rows) app.repo = 'site';
    await w.rounds.run();
    expect(w.said()).toContain('Reopen');
    expect(w.row().comment.there).toBeUndefined();
  });

  it('is never written anew where there was none', async () => {
    const w = await closed();
    set(w, { comment: false, remove: false });
    w.row().comment = {
      id: null,
      said: null,
      due: true,
      there: true,
      refused: [],
    };
    w.github.shop.comments.length = 0;
    await w.rounds.run();
    expect(w.github.shop.comments).toEqual([]);
    expect(w.row().comment.due).toBeUndefined();
  });

  it('waits while the stack is being cloned', async () => {
    const w = await closed();
    w.stack.cloning = {} as never;
    await w.rounds.run();
    expect(w.said()).toContain('Reopen');
  });

  it('puts an open one right too when its instance is gone and nobody follows it', async () => {
    const w = await closed();
    w.github.shop.reopen(1);
    await w.rounds.run();
    expect(w.said()).toContain('https://api.test');
    set(w, PREVIEWS_OFF);
    const before = w.asked('issues.update');
    await w.rounds.run();
    expect(w.said()).toContain('https://api.test');
    expect(w.asked('issues.update')).toBe(before);
    w.goes(w.instance.id);
    await w.rounds.run();
    expect(w.said()).toContain('nothing runs for it now');
    expect(w.said()).not.toMatch(/api\.test|new commit/);
  });

  it('tells nothing new on an open one once comments are off', async () => {
    const w = await closed();
    w.github.shop.reopen(1);
    await w.rounds.run();
    set(w, { comment: false });
    w.github.shop.push(1, 'two');
    const before = w.said();
    await w.rounds.run();
    await w.builtNow();
    expect(w.said()).toBe(before);
  });
});
