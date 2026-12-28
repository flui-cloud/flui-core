import { pushFor } from './push-message';

const now = new Date('2026-12-27T10:00:00Z');
const item = (over: object = {}) =>
  ({
    id: 'item-1',
    state: 'waiting',
    openUntil: new Date(now.getTime() + 90_000),
    changedAt: now,
    title: 'Restart checkout-api',
    body: 'secret plans',
    link: '/agents/requests/1',
    ...over,
  }) as unknown as Parameters<typeof pushFor>[0];

describe('what a phone is told', () => {
  it('is only what sort of thing it is, and which item to open', () => {
    expect(pushFor(item(), now)).toEqual({
      message: { v: 1, about: 'request', id: 'item-1' },
      ttlSeconds: 90,
      urgent: true,
    });
  });

  it.each([
    ['attention', 'attention'],
    ['failed', 'attention'],
    ['done', 'news'],
    ['closed', 'news'],
    ['info', 'news'],
  ])('%s is told as %s, without hurry', (state, about) => {
    const push = pushFor(item({ state, openUntil: null }), now);
    expect(push?.message.about).toBe(about);
    expect(push?.urgent).toBe(false);
  });

  it.each([
    ['still running', { state: 'running' }],
    ['a request nobody can answer any more', { openUntil: now }],
    ['read meanwhile', { readAt: now }],
    ['put away', { archivedAt: now }],
    ['deleted', { removedAt: now }],
    [
      'found out long after',
      { state: 'failed', changedAt: new Date(now.getTime() - 2 * 3600_000) },
    ],
  ])('nothing for something %s', (_why, over) => {
    expect(pushFor(item(over), now)).toBeNull();
  });
});
