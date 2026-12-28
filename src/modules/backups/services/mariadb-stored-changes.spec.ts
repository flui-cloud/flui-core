jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { MariadbPitrService } from './mariadb-pitr.service';

const FOLDER = 'pre/mariadb/app-1/g1/binlog/';

function read(pages: Array<Array<[string, string]>> | Error) {
  const listObjects = jest.fn(
    async (_creds: unknown, _prefix: string, token?: string) => {
      if (pages instanceof Error) throw pages;
      const n = Number(token ?? 0);
      const page = pages[n] ?? [];
      return {
        keys: page.map(([name]) => FOLDER + name),
        objects: page.map(([name, at]) => ({
          key: FOLDER + name,
          at: new Date(at),
        })),
        hasMore: n + 1 < pages.length,
        continuationToken: String(n + 1),
      };
    },
  );
  const s: any = Object.create(MariadbPitrService.prototype);
  Object.assign(s, {
    destinations: { toCredentials: () => ({}) },
    storage: { forProvider: () => ({ listObjects }) },
  });
  const answer = s.changesInStorage('app-1', {
    destination: { provider: 's3' },
    generation: 'g1',
    engineRef: 'base-2026-12-27T1415',
  });
  return { answer, listObjects };
}

describe('what the storage has after a copy of a MariaDB that is gone', () => {
  it('is nothing when it has no change', async () => {
    const { answer, listObjects } = read([[]]);
    expect(await answer).toEqual({
      any: false,
      afterCopy: false,
      lastAt: null,
    });
    expect(listObjects.mock.calls[0][1]).toBe('mariadb/app-1/g1/binlog/');
  });

  it('is nothing when the last one was saved well before the copy began', async () => {
    const { answer } = read([
      [
        ['binlog.000001.zst.bin', '2026-12-20T10:00:00Z'],
        ['binlog.000002.bin', '2026-12-27T13:54:00Z'],
      ],
    ]);
    expect(await answer).toEqual({
      any: true,
      afterCopy: false,
      lastAt: new Date('2026-12-27T13:54:00Z'),
    });
  });

  it.each([
    ['while it was taken', '2026-12-27T14:16:00Z'],
    ['so close to it that the clocks may differ', '2026-12-27T13:56:00Z'],
    ['after it', '2026-12-28T09:00:00Z'],
  ])('may be something when one was saved %s', async (_what, at) => {
    const { answer } = read([
      [['binlog.000001', '2026-12-20T10:00:00Z']],
      [['binlog.000002.zst.bin', at]],
    ]);
    expect(await answer).toEqual({
      any: true,
      afterCopy: true,
      lastAt: new Date(at),
    });
  });

  it('is read whole however many there are: one every five minutes for years', async () => {
    const page = (n: number): Array<[string, string]> =>
      Array.from({ length: 1000 }, (_, i) => [
        `binlog.${String(n * 1000 + i).padStart(6, '0')}.zst.bin`,
        n === 150 && i === 500
          ? '2026-12-28T09:00:00Z'
          : '2026-12-20T10:00:00Z',
      ]);
    const { answer, listObjects } = read(
      Array.from({ length: 300 }, (_, n) => page(n)),
    );
    expect(await answer).toEqual({
      any: true,
      afterCopy: true,
      lastAt: new Date('2026-12-28T09:00:00Z'),
    });
    expect(listObjects).toHaveBeenCalledTimes(300);
  });

  it('is not known when it does not answer', async () => {
    await expect(read(new Error('503')).answer).rejects.toThrow('503');
  });
});

describe('whether the last copy of a MariaDB that is gone comes back alone', () => {
  const LOG = 'binlog.000004';
  const BASE = 'pre/mariadb/app-1/g1/base/';
  const answer = (logs: string[] | Error, bases: string[] | Error) => {
    const s: any = Object.create(MariadbPitrService.prototype);
    Object.assign(s, {
      destinations: { toCredentials: () => ({}) },
      storage: {
        forProvider: () => ({
          listObjects: async (_c: unknown, prefix: string) => {
            const [folder, names] = prefix.endsWith('/binlog/')
              ? ([FOLDER, logs] as const)
              : ([BASE, bases] as const);
            if (names instanceof Error) throw names;
            return {
              objects: names.map((name) => ({
                key: folder + name,
                at: new Date(),
              })),
              hasMore: false,
            };
          },
        }),
      },
    });
    return s.copyStandsAlone(
      'app-1',
      {
        destination: { provider: 's3' },
        generation: 'g1',
        engineRef: 'base-2026-12-27T1415',
      },
      LOG,
    );
  };
  const mine = 'base-2026-12-27T1415/binlog_info';

  it.each([
    ['binlog.000003.zst', mine],
    ['binlog.000005.zst.bin', `${mine}.bin`],
  ])('is so when its log is not there: only %s', async (log, base) => {
    expect(
      await answer([log], ['base-2026-12-20T1415/binlog_info', base]),
    ).toBe(true);
  });

  it.each(['', '.zst', '.bin', '.zst.bin'])(
    'is not when its log is there as "%s"',
    async (as) => {
      expect(await answer([LOG + as], [mine])).toBe(false);
    },
  );

  it('is not when a later copy is there, or this one is not', async () => {
    const later = 'base-2026-12-28T1415/binlog_info';
    expect(await answer([], [mine, later])).toBe(false);
    expect(await answer([], ['base-2026-12-20T1415/binlog_info'])).toBe(false);
  });

  it('is not known when either cannot be listed', async () => {
    await expect(answer(new Error('503'), [mine])).rejects.toThrow('503');
    await expect(answer([], new Error('503'))).rejects.toThrow('503');
  });
});
