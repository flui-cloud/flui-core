import { Logger } from '@nestjs/common';
import { ofComponent } from './executor/executor-errors';
import { inFull } from './executor/pass';

/** Why something could not be done, for people. What a program answered goes to the log only. */
export function plainly(log: Logger, what: string, error: unknown): string {
  const told = ofComponent(error);
  log.warn(`${what}: ${inFull(told)}`);
  return told.message;
}

/** The same for a removal that ended on an error, whose record holds what the cluster said. */
export function stoppedHalfway(
  log: Logger,
  what: string,
  said: string | null | undefined,
): string | null {
  if (!said) return null;
  log.warn(`${what}: ${said}`);
  return 'Its removal stopped before it was finished. Flui tries again by itself.';
}
