import { rolloutNotes } from './rollout-note';

const app = { id: 'a1', name: 'shop', userId: 'owner' };
const began = new Date('2026-12-27T10:00:00Z');
const after = (s: number) => new Date(began.getTime() + s * 1000);

describe('how a change made directly on an application is told', () => {
  it('tells only whoever made it when it worked, and quietly when they were still there', () => {
    const [quick, ...others] = rolloutNotes(
      app,
      'ada',
      'restart',
      began,
      null,
      after(5),
    );
    expect(others).toEqual([]);
    expect(quick).toMatchObject({
      recipientUserId: 'ada',
      title: 'shop: restart finished',
      quiet: true,
    });
    expect(
      rolloutNotes(app, 'ada', 'restart', began, null, after(90))[0].quiet,
    ).toBe(false);
  });

  it('tells a failure to the owner too, once each', () => {
    const who = (by?: string) =>
      rolloutNotes(app, by, 'scale', began, 'No room.', after(1)).map(
        (n) => n.recipientUserId,
      );
    expect(who('ada')).toEqual(['ada', 'owner']);
    expect(who('owner')).toEqual(['owner']);
    expect(who(undefined)).toEqual(['owner']);
  });
});
