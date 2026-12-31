import type { LiveSample } from './live-measure.core';

export const HISTORY_EVERY_MS = 15 * 60_000;
export const HISTORY_ROUNDS = 5;
/** The program with its start, and the first download of its image. */
export const HISTORY_PROGRAM_MS = 45_000;
export const HISTORY_SHOWN_MS = 24 * 60 * 60_000;
export const HISTORY_KEPT_MS = 2 * HISTORY_SHOWN_MS;

export interface LinkSummary {
  link: string;
  ms: number | null;
  spread: number | null;
  sent: number;
  lost: number;
}

/** One line per link that was measured, whether it answered or not. */
export function summarize(samples: LiveSample[]): LinkSummary[] {
  const byLink = new Map<string, (number | null)[]>();
  for (const { link, ms } of samples) {
    byLink.set(link, [...(byLink.get(link) ?? []), ms]);
  }
  return [...byLink].map(([link, all]) => {
    const answers = all
      .filter((ms): ms is number => ms !== null)
      .sort((a, b) => a - b);
    const some = answers.length > 0;
    return {
      link,
      ms: some ? answers[Math.floor((answers.length - 1) / 2)] : null,
      spread: some ? round(answers.at(-1)! - answers[0]) : null,
      sent: all.length,
      lost: all.length - answers.length,
    };
  });
}

const round = (ms: number) => Math.round(ms * 100) / 100;

/** The start of the quarter of an hour, the same for every copy of the API. */
export function slotOf(now: number): Date {
  return new Date(Math.floor(now / HISTORY_EVERY_MS) * HISTORY_EVERY_MS);
}
