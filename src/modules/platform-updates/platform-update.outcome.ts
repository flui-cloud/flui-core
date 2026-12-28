import { isUuid } from '../action-cycle/commands/command.core';

/**
 * Starting an update that is already under way, or resuming one, answers with
 * the operation there is instead of making a new one.
 */
export function updateOperationOf(result: unknown): string | undefined {
  const id = (result as { id?: unknown } | null | undefined)?.id;
  return isUuid(id) ? id : undefined;
}
