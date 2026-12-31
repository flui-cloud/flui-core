jest.mock('@kubernetes/client-node', () => ({}));

import { PAUSE_MS, SpeedTestService, TESTS_A_DAY } from './speed-test.service';

const place = (id: string, more: object = {}) => ({
  id,
  name: id,
  provider: 'hetzner',
  region: 'nbg1',
  running: true,
  address: '88.0.0.1',
  port: 443,
  node: null,
  kubeconfig: id,
  ...more,
});

function setup(places = [place('a'), place('b')]) {
  const rows: any[] = [];
  const matches = (row: any, where: any) =>
    (where.id === undefined || row.id === where.id) &&
    (where.endedAt === undefined ||
      (where.endedAt.type === 'not') === (row.endedAt !== null)) &&
    (where.startedAt?.type !== 'lessThan' ||
      row.startedAt < where.startedAt.value) &&
    (where.startedAt?.type !== 'moreThan' ||
      row.startedAt > where.startedAt.value);
  const newest = (key: string) => (a: any, b: any) => +b[key] - +a[key];
  const tests = {
    create: (row: any) => ({
      id: String(rows.length),
      forth: null,
      back: null,
      problem: null,
      ...row,
    }),
    save: jest.fn(async (row: any) => {
      if (rows.some((r) => r.endedAt === null)) {
        throw Object.assign(new Error('duplicate'), { code: '23505' });
      }
      rows.push(row);
      return row;
    }),
    find: async ({ where }: any) =>
      rows.filter((r) => matches(r, where)).sort(newest('startedAt')),
    findOne: async ({ where }: any) =>
      rows.filter((r) => matches(r, where)).sort(newest('endedAt'))[0] ?? null,
    countBy: async (where: any) => rows.filter((r) => matches(r, where)).length,
    update: async (where: any, change: any) => {
      const by = typeof where === 'string' ? { id: where } : where;
      rows
        .filter((r) => matches(r, by))
        .forEach((r) => Object.assign(r, change));
    },
  };
  const measure = jest.fn(
    async (
      from: any,
      _to: any,
      say: (now: number) => void,
    ): Promise<number | null> => {
      say(1);
      return from.id === 'a' ? 900 : 400;
    },
  );
  const open = jest.fn(async () => undefined);
  const close = jest.fn(async () => undefined);
  const service = new SpeedTestService(
    tests as never,
    { read: async () => ({ places, left: 0 }) } as never,
    { measure, open, close } as never,
  );
  return { service, rows, measure, close };
}

const settle = () => jest.advanceTimersByTimeAsync(0);

describe('the speed test', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-30T20:00:00Z') });
  });
  afterEach(() => jest.useRealTimers());

  it('goes one way and then the other', async () => {
    const { service, measure } = setup();
    await service.start('clusters', 'a_b');
    await settle();
    const { running, last } = await service.read('clusters');
    expect(running).toBeNull();
    expect(last).toEqual([
      expect.objectContaining({ link: 'a_b', forth: 900, back: 400 }),
    ]);
    expect(measure.mock.calls.map(([f, t]: any) => [f.id, t.id])).toEqual([
      ['a', 'b'],
      ['b', 'a'],
    ]);
  });

  it('is one at a time on the whole installation, even when asked at once', async () => {
    const { service, measure } = setup();
    measure.mockImplementation(() => new Promise(() => undefined));
    const asked = await Promise.allSettled([
      service.start('clusters', 'a_b'),
      service.start('clusters', 'a_b'),
    ]);
    expect(asked.map((a) => a.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    await expect(service.start('clusters', 'a_b')).rejects.toThrow(
      'already running',
    );
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('rests a minute, and stops at twenty in a day', async () => {
    const { service } = setup();
    for (let i = 0; i < TESTS_A_DAY; i++) {
      await service.start('clusters', 'a_b');
      await settle();
      await expect(service.start('clusters', 'a_b')).rejects.toThrow(
        i < TESTS_A_DAY - 1 ? /Wait 60 seconds/ : /last of 20/,
      );
      jest.advanceTimersByTime(PAUSE_MS);
    }
    await expect(service.start('clusters', 'a_b')).rejects.toMatchObject({
      status: 429,
    });
    jest.advanceTimersByTime(24 * 60 * 60_000);
    await expect(service.start('clusters', 'a_b')).resolves.toBeDefined();
  });

  it('says what did not arrive, and does not try the other way', async () => {
    const { service, measure, close } = setup();
    measure.mockResolvedValue(null);
    await service.start('clusters', 'a_b');
    await settle();
    const { last } = await service.read('clusters');
    expect(close).toHaveBeenCalledTimes(1);
    expect(last[0].problem).toBe('The data did not get from a to b');
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('does not stay under way when the API that ran it is gone', async () => {
    const { service, measure } = setup();
    measure.mockImplementation(() => new Promise(() => undefined));
    await service.start('clusters', 'a_b');
    jest.advanceTimersByTime(6 * 60_000);
    const { running, last } = await service.read('clusters');
    expect(running).toBeNull();
    expect(last[0].problem).toBe('Flui restarted during the test');
  });

  it('moves nothing where a side cannot be reached, or on a link that is not there', async () => {
    const { service, measure } = setup([
      place('a'),
      place('b', { address: null }),
    ]);
    await expect(service.start('clusters', 'a_b')).rejects.toThrow(
      'b cannot be reached',
    );
    await expect(service.start('clusters', 'a_z')).rejects.toThrow(
      'no such link',
    );
    expect(measure).not.toHaveBeenCalled();
  });
});
