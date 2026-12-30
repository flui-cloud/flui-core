import { MemoryRepository } from '../../sandbox/testing/memory-repository';

/** What the row services ask of a query builder: an insert that gives way, and an update of what is free. */
export class LockableRepository<
  T extends { id: string; lockToken?: string; lockExpiresAt?: Date },
> extends MemoryRepository<T> {
  constructor(
    private readonly isTaken: (held: T, row: Partial<T>) => boolean,
    private readonly defaults: Partial<T> = {},
  ) {
    super();
  }

  // What was read stays as it was, as with a database.
  override findOne = async (query: any): Promise<T | null> => {
    const found = (await this.find(query))[0];
    return found ? { ...found } : null;
  };

  createQueryBuilder = () => ({
    insert: () => ({
      values: (row: Partial<T>) => ({
        orIgnore: () => ({ execute: () => this.insertFree(row) }),
      }),
    }),
    update: () => ({ set: (set: Partial<T>) => this.updating(set) }),
  });

  private updating(set: Partial<T>) {
    return {
      where: (_: string, { id, token }: { id: string; token?: string }) => ({
        andWhere: () => ({ execute: () => this.updateFree(id, set) }),
        execute: () => this.updateHeld(id, token, set),
      }),
    };
  }

  private async insertFree(row: Partial<T>): Promise<void> {
    if (this.rows.some((held) => this.isTaken(held, row))) return;
    await this.save(this.create({ ...this.defaults, ...row }));
  }

  private async updateFree(id: string, set: Partial<T>) {
    const now = new Date();
    return this.write(
      this.rows.find(
        (r) => r.id === id && (!r.lockExpiresAt || r.lockExpiresAt < now),
      ),
      set,
    );
  }

  private async updateHeld(id: string, token: string, set: Partial<T>) {
    return this.write(
      this.rows.find((r) => r.id === id && r.lockToken === token),
      set,
    );
  }

  private write(row: T | undefined, set: Partial<T>) {
    if (row) Object.assign(row, set);
    return { affected: row ? 1 : 0 };
  }
}
