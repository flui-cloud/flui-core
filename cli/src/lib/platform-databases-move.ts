import type { PlatformDatabasesView } from 'src/modules/platform-databases/platform-databases.core';

const LOOK_EVERY_MS = 3_000;
const LIMIT_MS = 30 * 60 * 1000;
const OVER = new Set(['moved', 'refused', 'back', 'stuck']);

export interface FollowWith {
  view: () => Promise<PlatformDatabasesView>;
  log: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Waits for a move Flui itself is off for: no answer is what is expected, not
 * an error, until the limit. Null when it never came back.
 */
export async function followMove(
  startedAt: string | null,
  on: FollowWith,
): Promise<PlatformDatabasesView | null> {
  const now = on.now ?? Date.now;
  const sleep =
    on.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const since = Date.parse(startedAt ?? '') - 60_000;
  const until = now() + LIMIT_MS;
  while (now() < until) {
    await sleep(LOOK_EVERY_MS);
    const view = await on.view().catch(() => null);
    if (!view) {
      on.log('Flui is off while its databases move');
      continue;
    }
    const move = view.move;
    const ours = Date.parse(move?.startedAt ?? '') >= since;
    if (move && ours && OVER.has(move.state)) return view;
    if (move && ours) on.log(move.says.replace(/\.$/, ''));
  }
  return null;
}
