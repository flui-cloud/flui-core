import { setTimeout as sleep } from 'node:timers/promises';
import { DataSource } from 'typeorm';
import { withAdvisoryLock } from './advisory-lock';

const PAUSE_MS = 250;
const ATTEMPTS = 240;

/**
 * A turn keeps a database connection for as long as it lasts, and the work done
 * in it needs others. More of them at once in one copy of the API could use up
 * the pool, each waiting for a connection another one keeps.
 */
const HELD_AT_ONCE = 4;
let held = 0;

/**
 * Runs `work` once nobody else holds the same named lock, on any copy of the
 * API. Asks again rather than waiting on the lock, so whoever waits keeps no
 * connection; gives up after a minute.
 */
export async function takeTurn<T>(
  dataSource: DataSource,
  name: string,
  work: () => Promise<T>,
): Promise<{ ran: true; result: T } | { ran: false }> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(PAUSE_MS);
    if (held >= HELD_AT_ONCE) continue;
    held++;
    try {
      const turn = await withAdvisoryLock(dataSource, name, work);
      if (turn.ran) return turn;
    } finally {
      held--;
    }
  }
  return { ran: false };
}
