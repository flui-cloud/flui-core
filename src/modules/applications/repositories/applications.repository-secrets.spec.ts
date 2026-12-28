jest.mock('node:timers/promises', () => ({
  setTimeout: () => new Promise((resolve) => setImmediate(resolve)),
}));

import { ApplicationsRepository } from './applications.repository';

/** One database, whose locks belong to the connection that took them. */
function setup() {
  const held = new Set<string>();
  let connections = 0;

  const connection = {
    createQueryRunner: () => ({
      connect: async () => {
        connections++;
      },
      release: async () => {
        connections--;
      },
      query: async (sql: string, key: number[]) => {
        const name = key.join('/');
        if (sql.includes('unlock')) return held.delete(name);
        if (held.has(name)) return [{ held: false }];
        held.add(name);
        return [{ held: true }];
      },
    }),
  };
  const repository = new ApplicationsRepository({
    manager: { connection },
  } as never);
  return { repository, connections: () => connections };
}

const pause = () => new Promise((resolve) => setImmediate(resolve));

describe('changing the secrets of a repository', () => {
  it('happens one at a time, whatever the letters of its name', async () => {
    const { repository } = setup();
    const steps: string[] = [];
    const change = (name: string, repo: string) =>
      repository.withRepositorySecrets(repo, async () => {
        steps.push(`${name} in`);
        for (let i = 0; i < 5; i++) await pause();
        steps.push(`${name} out`);
      });
    await Promise.all([change('a', 'Acme/Shop'), change('b', 'acme/shop')]);
    expect(steps).toEqual(['a in', 'a out', 'b in', 'b out']);
  });

  it('does not wait for another repository', async () => {
    const { repository } = setup();
    await repository.withRepositorySecrets('acme/shop', () =>
      repository.withRepositorySecrets('acme/blog', async () => undefined),
    );
  });

  it('gives up saying nothing was changed, and keeps no connection', async () => {
    const { repository, connections } = setup();
    let done!: () => void;
    const first = repository.withRepositorySecrets(
      'acme/shop',
      () => new Promise<void>((resolve) => (done = resolve)),
    );
    await pause();
    const work = jest.fn();
    await expect(
      repository.withRepositorySecrets('acme/shop', work),
    ).rejects.toThrow('Nothing was changed');
    expect(work).not.toHaveBeenCalled();
    done();
    await first;
    expect(connections()).toBe(0);
  });
});
