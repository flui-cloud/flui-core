import { describeError } from '../../shared/utils/error.util';
import type { StackInstanceState } from '../core/stack-instance-state.core';
import { TroubleError } from './executor-errors';

export interface PassOutcome {
  state: StackInstanceState;
  /** When to look again: 0 is at once, null leaves it to whoever asks next. */
  againInMs: number | null;
}

/** Renewed while a pass goes on, so it only runs out when its worker is gone. */
export const HOLD_MS = 2 * 60_000;
const RENEW_MS = 30_000;

export const NEXT_LOOK_MS = 10_000;
export const AFTER_TROUBLE_MS = 30_000;
/** What may pass has this long to, without anything working in between. */
export const GIVE_UP_MS = 20 * 60_000;

/**
 * Keeps a lock for as long as a pass goes on. `lost` is aborted once it is
 * somebody else's: what takes long ends while the lock still lasts, so nothing
 * is made behind whoever has it next.
 */
export function renewLock(keep: () => Promise<boolean>): {
  lost: AbortSignal;
  end: () => void;
} {
  const lost = new AbortController();
  const renewal = setInterval(
    () =>
      void keep()
        .catch(() => false)
        .then((kept) => kept || lost.abort()),
    RENEW_MS,
  );
  return { lost: lost.signal, end: () => clearInterval(renewal) };
}

export const isOver = (since: Date | string | null | undefined): boolean =>
  !!since && Date.now() - new Date(since).getTime() >= GIVE_UP_MS;

export const gaveUp = ({ message }: Error): string =>
  `${message} It went on for ${GIVE_UP_MS / 60_000} minutes, so Flui stopped trying.`;

export const named = (names: string[]): string =>
  names.map((n) => `"${n}"`).join(', ');

/** For the log: what a program said too, which people are not shown. */
export const inFull = (error: Error): string =>
  error instanceof TroubleError && error.cause
    ? `${error.message} (${describeError(error.cause)})`
    : error.message;
