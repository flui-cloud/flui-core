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
  it('is what it is about and which item to open, never what is written under it', () => {
    expect(pushFor(item(), now)).toEqual({
      message: {
        v: 1,
        about: 'request',
        id: 'item-1',
        title: 'Restart checkout-api',
      },
      ring: 'answer',
      ttlSeconds: 90,
      urgent: true,
    });
  });

  it.each([
    ['failed', 'error', 'attention'],
    ['attention', 'error', 'attention'],
    ['attention', 'warning', 'news'],
    ['done', 'success', 'news'],
    ['info', 'info', 'news'],
  ])('%s, %s, is told as %s, without hurry', (state, tone, about) => {
    const push = pushFor(item({ state, tone, openUntil: null }), now);
    expect(push?.message.about).toBe(about);
    expect(push?.urgent).toBe(false);
  });

  it('is what its source said it is worth, over the state', () => {
    const slow = { state: 'attention', tone: 'warning', rings: 'problem' };
    expect(pushFor(item(slow), now)?.message.about).toBe('attention');
    const byKey = { state: 'failed', tone: 'error', rings: 'none' };
    expect(pushFor(item(byKey), now)).toBeNull();
  });

  it('keeps a long title short enough for a locked screen', () => {
    const push = pushFor(item({ title: 'a'.repeat(200) }), now);
    expect(push?.message.title).toHaveLength(120);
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
