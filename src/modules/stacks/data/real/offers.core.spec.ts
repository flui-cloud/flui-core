import type { SettledChoice } from './data-choice.core';
import { emptyNotes } from './offers.core';
import { codedWords } from '../../testing/copy-note-words';

const part = (
  label: string,
  image: string,
  more: Partial<SettledChoice> = {},
): SettledChoice => ({
  component: {
    label,
    image: { ref: image },
    configuration: {},
  } as unknown as SettledChoice['component'],
  use: 'empty',
  ...more,
});
const HOLDS_WORK = { because: 'it may hold work that waits' };
const cache = part('cache', 'redis:8', HOLDS_WORK);
const events = part('events', 'redis:8', HOLDS_WORK);
const db = part('db', 'postgres:17', { because: 'it may not match' });
const other = part('other', 'mariadb:11', { because: 'it may not match' });

const emptied = (...asked: Parameters<typeof emptyNotes>) =>
  codedWords(emptyNotes(...asked));

describe('why some of the data starts empty', () => {
  it('is said once on another cluster, with the name of each', () => {
    expect(emptied([cache, db, events, other], true)).toEqual([
      '"cache", "events" start empty: to another cluster only PostgreSQL and MariaDB go, from a backup.',
      '"db", "other" start empty unless you choose to copy them: it may not match.',
    ]);
  });

  it('is said of one as of one', () => {
    expect(emptied([cache, db], true)).toEqual([
      '"cache" starts empty: to another cluster only PostgreSQL and MariaDB go, from a backup.',
      '"db" starts empty unless you choose to copy it: it may not match.',
    ]);
  });

  it('is said of nothing that is copied, nor without a reason', () => {
    const copied = { ...db, use: 'copy' as const };
    const chosen = part('chosen', 'postgres:17');
    expect(emptied([copied, chosen], true)).toEqual([]);
    expect(emptied([copied, chosen], false)).toEqual([]);
  });

  it('is said of each on the cluster of the original', () => {
    expect(emptied([cache, events], false)).toEqual([
      '"cache" starts empty unless you choose to copy it: it may hold work that waits.',
      '"events" starts empty unless you choose to copy it: it may hold work that waits.',
    ]);
  });
});
