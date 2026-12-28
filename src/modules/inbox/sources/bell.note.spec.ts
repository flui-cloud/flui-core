import { BellNews, bellNote } from './bell.note';

const news = (over: Partial<BellNews> = {}): BellNews => ({
  id: 'e1',
  kind: 'fired',
  title: 'Application shop is down',
  severity: 'critical',
  summary: null,
  startsAt: new Date('2026-12-28T10:00:00Z'),
  ...over,
});

describe('news from the bell, as an Inbox item', () => {
  it('names the application once, and says first when a thing is over', () => {
    const shop = { applicationId: 'a1', applicationSlug: 'shop' };
    expect(bellNote(news(shop)).title).toBe('Application shop is down');
    expect(
      bellNote(news({ ...shop, title: 'Volume data is over 80% full' })).title,
    ).toBe('shop: Volume data is over 80% full');
    expect(bellNote(news({ ...shop, kind: 'resolved' }))).toEqual(
      expect.objectContaining({
        title: 'Recovered: Application shop is down',
        tone: 'success',
        link: '/apps/applications/a1',
      }),
    );
  });

  it('leaves the words of a notice alone', () => {
    expect(
      bellNote(news({ kind: 'resolved', notice: true, title: 'Access' })).title,
    ).toBe('Access');
  });
});
