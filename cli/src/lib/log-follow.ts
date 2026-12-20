import type { AppLogEntry } from './services/cli-app.service';

/**
 * What a follow has already printed. The next query starts at `since`, which
 * is inclusive, so lines from that millisecond come back and are told apart by
 * `printedAtSince`.
 */
export interface FollowCursor {
  since: string | null;
  printedAtSince: Set<string>;
}

export function emptyCursor(): FollowCursor {
  return { since: null, printedAtSince: new Set() };
}

function keyOf(e: AppLogEntry): string {
  return `${e.pod ?? ''}\u0000${e.container ?? ''}\u0000${e.message}`;
}

/** The entries not printed yet, oldest first, and the cursor after them. */
export function advance(
  cursor: FollowCursor,
  entries: AppLogEntry[],
): { fresh: AppLogEntry[]; cursor: FollowCursor } {
  const ordered = [...entries].sort(
    (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp),
  );
  const fresh = ordered.filter((e) => {
    if (cursor.since === null) return true;
    const t = Date.parse(e.timestamp);
    const since = Date.parse(cursor.since);
    if (t < since) return false;
    return t > since || !cursor.printedAtSince.has(keyOf(e));
  });
  if (fresh.length === 0) return { fresh, cursor };

  const since = fresh.at(-1)!.timestamp;
  const printedAtSince = new Set(
    since === cursor.since ? cursor.printedAtSince : [],
  );
  for (const e of fresh) {
    if (e.timestamp === since) printedAtSince.add(keyOf(e));
  }
  return { fresh, cursor: { since, printedAtSince } };
}

/**
 * After a first read cut short by its limit, lines of the last millisecond it
 * did not return are older than what was printed, not new: start after it.
 */
export function pastBoundary(cursor: FollowCursor): FollowCursor {
  if (cursor.since === null) return cursor;
  return {
    since: new Date(Date.parse(cursor.since) + 1).toISOString(),
    printedAtSince: new Set(),
  };
}
