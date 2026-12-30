jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ApplicationLogsController } from './application-logs.controller';

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);

const search = async (from: Date | null, query: object) => {
  const getAppLogs = jest.fn(
    async (_id: string, _query: { start?: string }) => ({
      count: 1,
    }),
  );
  const controller = new ApplicationLogsController(
    { getAppLogs } as never,
    { findById: async () => ({ clusterId: 'c', slug: 'db' }) } as never,
    { linesFrom: async () => from } as never,
  );
  const { count } = await controller.getApplicationLogs(
    'app-1',
    query as never,
  );
  return { count, start: getAppLogs.mock.calls[0]?.[1].start };
};

describe('the log of an application that held data as it is in the original', () => {
  const from = ago(2);

  it.each([
    ['without a start', {}],
    ['from before', { start: ago(5).toISOString() }],
    ['from no date at all', { start: 'yesterday' }],
  ])('begins after that, %s', async (_what, query) => {
    expect((await search(from, query)).start).toBe(from.toISOString());
  });

  it('has nothing of a time that ended before', async () => {
    const end = ago(3).toISOString();
    expect(await search(from, { start: ago(5).toISOString(), end })).toEqual({
      count: 0,
      start: undefined,
    });
  });

  it('is searched as asked from a later start, or when that was long ago', async () => {
    const start = ago(1).toISOString();
    expect((await search(from, { start })).start).toBe(start);
    expect((await search(ago(72), {})).start).toBeUndefined();
  });

  it('is searched as asked for any other application', async () => {
    const start = ago(400).toISOString();
    expect((await search(null, { start })).start).toBe(start);
    expect((await search(null, {})).start).toBeUndefined();
  });
});
