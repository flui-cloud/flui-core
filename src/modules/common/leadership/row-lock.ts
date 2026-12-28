import { randomUUID } from 'node:crypto';
import { ObjectLiteral, Repository } from 'typeorm';

interface LockedRow extends ObjectLiteral {
  lockToken: string | null;
  lockExpiresAt: Date | null;
}

/**
 * Take the row for work that outlasts any transaction, writing `also` with it.
 *
 * A conditional UPDATE, not a transaction: that work takes minutes, and a
 * transaction held that long is a different failure. The expiry is what
 * survives an API restart in the middle of it — the row becomes takeable again
 * instead of staying locked forever. Null when somebody else holds it.
 */
export async function lockRow<T extends LockedRow>(
  rows: Repository<T>,
  id: string,
  ttlMs: number,
  also: Partial<T> = {},
): Promise<string | null> {
  const token = randomUUID();
  const result: { affected?: number } = await rows
    .createQueryBuilder()
    .update()
    .set({
      ...also,
      lockToken: token,
      lockExpiresAt: new Date(Date.now() + ttlMs),
    })
    .where('id = :id', { id })
    .andWhere('("lockExpiresAt" IS NULL OR "lockExpiresAt" < now())')
    .execute();
  return result.affected === 1 ? token : null;
}

export async function unlockRow<T extends LockedRow>(
  rows: Repository<T>,
  id: string,
  token: string,
): Promise<void> {
  await rows
    .createQueryBuilder()
    .update()
    .set({ lockToken: null, lockExpiresAt: null } as Partial<T>)
    .where('id = :id AND "lockToken" = :token', { id, token })
    .execute();
}
