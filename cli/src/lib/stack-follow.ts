import { setTimeout as sleep } from 'node:timers/promises';
import ora from 'ora';

const EVERY_MS = 5000;
/** Room may have to come from a server that is added first. */
const LONGEST_MS = 45 * 60_000;

/**
 * Reads something again until it is settled, and says how far it is. A read
 * that got no answer is tried again: what is followed goes on without this
 * terminal. Null when it did not settle in time.
 */
export async function follow<T>(
  read: () => Promise<T>,
  { settled, say }: { settled: (now: T) => boolean; say: (now: T) => string },
  { quiet = false, longestMs = LONGEST_MS } = {},
): Promise<T | null> {
  const spinner = quiet ? null : ora();
  const until = Date.now() + longestMs;
  let started = false;
  try {
    while (Date.now() < until) {
      const now = await read().catch((error: { statusCode?: number }) => {
        if (error.statusCode && error.statusCode < 500) throw error;
        return null;
      });
      if (now !== null) {
        if (settled(now)) return now;
        if (spinner) {
          spinner.text = say(now);
          if (!started) spinner.start();
          started = true;
        }
      }
      await sleep(EVERY_MS);
    }
    return null;
  } finally {
    spinner?.stop();
  }
}
