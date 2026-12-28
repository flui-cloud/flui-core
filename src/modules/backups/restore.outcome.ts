/** The operation a restore into a new database is followed by. */
export const restoreOperation = (result: unknown): string | undefined =>
  (result as { infrastructureOperationId?: string } | null | undefined)
    ?.infrastructureOperationId;
