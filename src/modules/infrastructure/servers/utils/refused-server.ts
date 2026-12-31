import { OperationFailedError } from '../../../providers/module-host/operation-runner';

/** The provider will not make this server, however often it is asked. */
export function refusedForGood(error: unknown): boolean {
  return error instanceof OperationFailedError && error.isFinal;
}

/** Refused because it has none of that machine to sell right now: another moment may do. */
export function soldOutNow(error: unknown): boolean {
  return (
    error instanceof OperationFailedError && error.cause?.code === 'capacity'
  );
}

/** The same, where only the record of the operation says it. */
export class ServerRefused extends Error {
  constructor(
    message: string,
    readonly soldOut = false,
  ) {
    super(message);
  }
}
