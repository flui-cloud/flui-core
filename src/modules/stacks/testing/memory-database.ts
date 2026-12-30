import { MemoryRepository } from '../../sandbox/testing/memory-repository';

/** The tables of a world behind one manager, whose transactions are undone when they fail. */
export function memoryDatabase(
  repositories: Map<unknown, MemoryRepository<any>>,
) {
  const repository = <T extends object>(entity: unknown) =>
    repositories.get(entity) as unknown as MemoryRepository<T>;
  const manager = {
    find: (e: unknown, q: never) => repository(e).find(q),
    findOne: (e: unknown, q: never) => repository(e).findOne(q),
    save: async (e: unknown, rows: object[]) => {
      for (const row of rows) {
        const table = repository<object>(e);
        await table.save({ status: undefined, ...table.create(row) });
      }
    },
  };
  const db = {
    manager,
    transaction: async (work: (m: unknown) => Promise<void>) => {
      const before = [...repositories.values()].map(
        (r) => [r.rows, [...r.rows]] as const,
      );
      try {
        await work(manager);
      } catch (error) {
        for (const [rows, were] of before) {
          rows.splice(0, rows.length, ...were);
        }
        throw error;
      }
    },
  };

  return { repository, db };
}
