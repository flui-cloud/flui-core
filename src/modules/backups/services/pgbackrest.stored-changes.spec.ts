jest.mock('@kubernetes/client-node', () => ({}));

import { PgBackrestHaService } from './pgbackrest-ha.service';
import { PgBackrestService } from './pgbackrest.service';

const WAL = 'main/17-1/0000000100000000/000000010000000000000009';
const SUM = '-0123456789012345678901234567890123456789';

function read(
  objects: Array<[string, string]> | Error,
  summary?: Record<string, unknown>,
) {
  const listObjects = jest.fn(async (_creds: unknown, folder: string) => {
    if (objects instanceof Error) throw objects;
    return {
      keys: [],
      objects: objects.map(([name, at]) => ({
        key: `pre/${folder}${name}`,
        at: new Date(at),
      })),
      hasMore: false,
    };
  });
  const single: any = Object.assign(
    Object.create(PgBackrestService.prototype),
    {
      destinations: { toCredentials: () => ({}) },
      storage: { forProvider: () => ({ listObjects }) },
    },
  );
  const ha: any = Object.assign(Object.create(PgBackrestHaService.prototype), {
    single,
  });
  const base = { destination: { provider: 's3' }, engineRef: 'x', summary };
  return { single, ha, base, listObjects };
}

describe('what the storage has of a PostgreSQL that cannot be asked', () => {
  it('is up to the last piece of its log that arrived', async () => {
    const { single, base, listObjects } = read(
      [
        ['main/archive.info', '2026-12-29T09:00:00Z'],
        [`${WAL}${SUM}.zst`, '2026-12-28T09:00:00Z'],
        [
          `main/17-1/0000000100000000/00000001000000000000000A${SUM}.gz`,
          '2026-12-28T10:00:00Z',
        ],
        [`${WAL}.00000028.backup`, '2026-12-29T10:00:00Z'],
        ['main/17-1/00000002.history', '2026-12-29T11:00:00Z'],
      ],
      {
        repository: {
          objectKeyPrefix: 'pgbackrest/app-1/encrypted/',
          cipher: 'aes-256-cbc',
        },
      },
    );
    expect(await single.changesInStorage('app-1', base)).toEqual({
      any: true,
      afterCopy: true,
      lastAt: new Date('2026-12-28T10:00:00Z'),
    });
    expect(listObjects.mock.calls[0][1]).toBe(
      'pgbackrest/app-1/encrypted/archive/',
    );
  });

  it('is looked for where a copy from before encryption was written', async () => {
    const { single, base, listObjects } = read([]);
    expect(await single.changesInStorage('app-1', base)).toMatchObject({
      lastAt: null,
    });
    expect(listObjects.mock.calls[0][1]).toBe('pgbackrest/app-1/archive/');
  });

  it('is asked the same way of a highly available one', async () => {
    const { ha, base } = read([[`${WAL}${SUM}.zst`, '2026-12-28T09:00:00Z']]);
    expect(await ha.changesInStorage('app-1', base)).toMatchObject({
      lastAt: new Date('2026-12-28T09:00:00Z'),
    });
  });

  it('is not known when it does not answer', async () => {
    const { single, base } = read(new Error('503'));
    await expect(single.changesInStorage('app-1', base)).rejects.toThrow('503');
  });
});
