import { advance, emptyCursor, pastBoundary } from './log-follow';

const line = (timestamp: string, message: string, pod = 'api-1') => ({
  timestamp,
  message,
  pod,
});

describe('advance', () => {
  it('prints the first batch oldest first', () => {
    const { fresh } = advance(emptyCursor(), [
      line('2026-12-20T10:00:02.000Z', 'b'),
      line('2026-12-20T10:00:01.000Z', 'a'),
    ]);
    expect(fresh.map((e) => e.message)).toEqual(['a', 'b']);
  });

  it('skips what came back again from the inclusive start, and keeps what is new in the same millisecond', () => {
    const first = advance(emptyCursor(), [
      line('2026-12-20T10:00:01.000Z', 'a'),
      line('2026-12-20T10:00:02.000Z', 'b'),
    ]);
    const second = advance(first.cursor, [
      line('2026-12-20T10:00:02.000Z', 'b'),
      line('2026-12-20T10:00:02.000Z', 'b2'),
      line('2026-12-20T10:00:03.000Z', 'c'),
    ]);
    expect(second.fresh.map((e) => e.message)).toEqual(['b2', 'c']);
    const third = advance(second.cursor, [
      line('2026-12-20T10:00:03.000Z', 'c'),
    ]);
    expect(third.fresh).toEqual([]);
    expect(third.cursor).toBe(second.cursor);
  });

  it('keeps the cursor when nothing new arrived', () => {
    const first = advance(emptyCursor(), [
      line('2026-12-20T10:00:01.000Z', 'a'),
    ]);
    expect(advance(first.cursor, []).cursor).toBe(first.cursor);
  });

  it('after a first read cut by its limit, leaves out the rest of its last millisecond', () => {
    const first = advance(emptyCursor(), [
      line('2026-12-20T10:00:01.000Z', 'shown'),
    ]);
    const cursor = pastBoundary(first.cursor);
    expect(cursor.since).toBe('2026-12-20T10:00:01.001Z');
    const next = advance(cursor, [
      line('2026-12-20T10:00:01.000Z', 'older, cut by the limit'),
      line('2026-12-20T10:00:02.000Z', 'new'),
    ]);
    expect(next.fresh.map((e) => e.message)).toEqual(['new']);
  });
});
