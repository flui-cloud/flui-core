jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { FindOperator } from 'typeorm';
import { ClusterRebuildService } from '../services/cluster-rebuild.service';
import { ClusterRebuildProcessor } from './cluster-rebuild.processor';

const MINUTE = 60_000;
const NOW = new Date('2026-12-28T10:00:00Z').getTime();
const ago = (minutes: number) => new Date(NOW - minutes * MINUTE);

type Row = Record<string, any>;

const holds = (asked: unknown, held: any): boolean => {
  if (!(asked instanceof FindOperator)) return asked === held;
  if (asked.type === 'in') return (asked.value as any[]).includes(held);
  if (asked.type === 'moreThan') return held > (asked.value as any);
  if (asked.type === 'not') return !holds(asked.value, held);
  throw new Error(asked.type);
};

const row = (given: Row): Row => ({
  id: 'op-1',
  operationType: 'rebuild_cluster',
  resourceId: 'from',
  status: 'IN_PROGRESS',
  createdAt: ago(200),
  updatedAt: ago(200),
  ...given,
});

function world(rows: Row[]) {
  const repo = {
    findOne: jest.fn(async ({ where }: { where: Row | Row[] }) => {
      const any = [where].flat();
      return (
        rows.find((r) =>
          any.some((w) => Object.entries(w).every(([k, v]) => holds(v, r[k]))),
        ) ?? null
      );
    }),
    update: jest.fn(async ({ id }: { id: string }, patch: Row) => {
      const found = rows.find((r) => r.id === id);
      Object.assign(found, { updatedAt: new Date(Date.now()) }, patch);
    }),
    save: jest.fn(),
  };
  const rebuild = {
    execute: jest.fn(async () => ({ complete: true, apps: [] as Row[] })),
  };
  const processor = new ClusterRebuildProcessor(
    repo as never,
    rebuild as never,
  );
  const run = (operationId = 'op-1') =>
    processor.handle({
      data: { operationId, userId: 'u', fromId: 'from', toId: 'to' },
    } as never);
  const queue = { add: jest.fn() };
  const service = Object.assign(
    Object.create(ClusterRebuildService.prototype),
    { operationRepo: repo, infrastructureQueue: queue },
  );
  const refuse = () =>
    service.refuseConcurrentRun({ id: 'from', name: 'lost' }) as Promise<void>;
  return { repo, rebuild, run, refuse };
}

describe('which rebuild is still in flight', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });
  afterEach(() => jest.useRealTimers());

  it.each<[string, Row, boolean]>([
    ['one that still says so after hours', { updatedAt: ago(1) }, true],
    ['one left behind by a restart', { updatedAt: ago(30) }, false],
    [
      'one that waits its turn',
      { status: 'PENDING', createdAt: ago(30) },
      true,
    ],
    ['one that never got its turn', { status: 'PENDING' }, false],
    ['one that ended', { status: 'COMPLETED', updatedAt: ago(1) }, false],
    ['one of another cluster', { resourceId: 'x', updatedAt: ago(1) }, false],
  ])('%s', async (_what, given, isInFlight) => {
    const said = await world([row(given)])
      .refuse()
      .then(
        () => '',
        (e: Error) => e.message,
      );
    expect(said).toMatch(isInFlight ? /already running/ : /^$/);
  });

  it('says it is there for as long as one load takes', async () => {
    const rows = [row({ status: 'PENDING', createdAt: ago(0) })];
    const { rebuild, run, refuse, repo } = world(rows);
    let end: () => void;
    rebuild.execute.mockImplementation(
      () =>
        new Promise((done) => {
          end = () => done({ complete: true, apps: [] });
        }),
    );
    const ran = run();
    await jest.advanceTimersByTimeAsync(4 * 60 * MINUTE);
    await expect(refuse()).rejects.toThrow(/already running/);
    end();
    await ran;
    expect(rows[0].status).toBe('COMPLETED');
    const written = repo.update.mock.calls.length;
    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    expect(repo.update).toHaveBeenCalledTimes(written);
  });

  it('is told by a database that answers later, and stops for no miss', async () => {
    const { rebuild, run, repo } = world([row({})]);
    rebuild.execute.mockImplementation(
      () =>
        new Promise((done) =>
          setTimeout(() => done({ complete: true, apps: [] }), 3 * MINUTE),
        ),
    );
    const ran = run();
    await jest.advanceTimersByTimeAsync(1);
    repo.update.mockRejectedValueOnce(new Error('no answer'));
    await jest.advanceTimersByTimeAsync(3 * MINUTE);
    await expect(ran).resolves.toBeUndefined();
  });

  it('does not begin beside another one that is at it', async () => {
    const rows = [
      row({ id: 'op-2', status: 'PENDING', createdAt: ago(1) }),
      row({ updatedAt: ago(1) }),
    ];
    const { rebuild, run } = world(rows);
    await expect(run('op-2')).rejects.toThrow(/already running/);
    expect(rebuild.execute).not.toHaveBeenCalled();
    expect(rows[0].status).toBe('FAILED');
    expect(rows[1].status).toBe('IN_PROGRESS');
  });

  it('begins again after a restart, whoever waits behind it', async () => {
    const { rebuild, run } = world([
      row({ updatedAt: ago(1) }),
      row({ id: 'op-2', status: 'PENDING', createdAt: ago(1) }),
    ]);
    await run();
    expect(rebuild.execute).toHaveBeenCalled();
  });
});
