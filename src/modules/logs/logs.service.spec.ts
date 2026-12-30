import { ApplicationEntity } from '../applications/entities/application.entity';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { ClusterNodeEntity } from '../infrastructure/clusters/entities/cluster-node.entity';
import { LokiQueryService } from '../observability/services/loki-query.service';
import { LogReach, LogReachService } from './log-reach.service';
import { LogsService } from './logs.service';

const me = { userId: 'u1' } as AuthenticatedUser;
const NOW = Date.parse('2026-12-30T12:00:00Z');
const at = (secondsAgo: number) =>
  String(BigInt(NOW - secondsAgo * 1_000) * 1_000_000n);

const app = (id: string, slug: string, namespace: string) =>
  ({
    id,
    slug,
    name: slug.toUpperCase(),
    k8sNamespace: namespace,
    clusterId: 'c1',
  }) as ApplicationEntity;
const node = { id: 'n1', serverName: 'main-worker-1', clusterId: 'c1' };

const NOTHING: LogReach = {
  applications: [],
  linesFrom: new Map(),
  servers: [],
  flui: false,
  infrastructure: false,
};

function build(all: Partial<LogReach>, asked: Partial<LogReach> = all) {
  const loki = {
    streams: jest.fn().mockResolvedValue([]),
    series: jest.fn().mockResolvedValue([]),
    writers: jest.fn().mockResolvedValue([]),
  };
  const reach = {
    all: jest.fn().mockResolvedValue({ ...NOTHING, ...all }),
    of: jest.fn().mockResolvedValue({ ...NOTHING, ...asked }),
  };
  const service = new LogsService(
    loki as unknown as LokiQueryService,
    reach as unknown as LogReachService,
  );
  return { service, loki };
}

beforeEach(() => jest.useFakeTimers({ now: NOW }));
afterEach(() => jest.useRealTimers());

describe('LogsService.lines', () => {
  it('keeps only the exact pairs of application and namespace', async () => {
    const { service, loki } = build({
      applications: [app('a1', 'web', 'team-a'), app('a2', 'api', 'team-b')],
    });
    const labels = (namespace: string, container: string) => ({
      cluster_id: 'c1',
      namespace,
      container,
    });
    loki.streams.mockResolvedValue([
      { stream: labels('team-a', 'web'), values: [[at(1), 'mine']] },
      { stream: labels('team-b', 'web'), values: [[at(2), 'not mine']] },
    ]);
    const { answer } = await service.lines(me, {});
    expect(answer.lines.map((l) => [l.text, l.source.id])).toEqual([
      ['mine', 'a1'],
    ]);
    expect(loki.streams.mock.calls[0][0]).toBe(
      '{cluster_id=~"c1",namespace=~"team-a|team-b",container=~"api|web"}',
    );
  });

  it('asks nothing for who may read nothing', async () => {
    const { service, loki } = build({});
    const { answer, read } = await service.lines(me, {});
    expect(answer.lines).toEqual([]);
    expect(answer.before).toBeNull();
    expect(read).toBeNull();
    expect(loki.streams).not.toHaveBeenCalled();
  });

  it('counts refused sign-ins among the warnings, once', async () => {
    const { service, loki } = build({
      servers: [node as ClusterNodeEntity],
      infrastructure: true,
    });
    const refused = JSON.stringify({
      message: 'Invalid user admin from 198.51.100.24 port 40112',
      _PID: '7',
    });
    loki.streams.mockResolvedValue([
      {
        stream: { server_id: 'n1', service: 'sshd', level: 'info' },
        values: [[at(5), refused]],
      },
    ]);
    const { answer } = await service.lines(me, { level: 'warning' });
    expect(loki.streams).toHaveBeenCalledTimes(2);
    expect(answer.lines).toHaveLength(1);
    expect(answer.lines[0]).toMatchObject({
      level: 'warning',
      part: 'sshd',
      fields: null,
      source: { kind: 'server', name: 'main-worker-1' },
    });
  });

  it('reads text it searches for as text, not as a pattern', async () => {
    const { service, loki } = build({ flui: true, infrastructure: true });
    await service.lines(me, { search: 'a.b("c")' });
    expect(loki.streams.mock.calls[0][0]).toContain(
      String.raw`|~ "(?i)a\\.b\\(\"c\"\\)"`,
    );
  });

  it('refuses a range that ends before it starts, or is older than what is kept', async () => {
    const { service } = build({});
    const from = '2026-12-30T11:00:00Z';
    await expect(
      service.lines(me, { from, to: '2026-12-30T10:00:00Z' }),
    ).rejects.toThrow('7 days');
    await expect(
      service.lines(me, { to: '2026-12-01T10:00:00Z' }),
    ).rejects.toThrow('7 days');
  });

  it('shows nothing an application wrote before its copied data was prepared', async () => {
    const { service, loki } = build({
      applications: [app('a1', 'web', 'team-a'), app('a2', 'api', 'team-b')],
      linesFrom: new Map([['a2', NOW - 600_000]]),
    });
    await service.lines(me, {});
    const asked = loki.streams.mock.calls.map(([words, { startNs }]) => [
      /container=~"(.+?)"/.exec(words)?.[1],
      startNs,
    ]);
    expect(asked).toEqual([
      ['web', at(3_600)],
      ['api', at(600)],
    ]);
    loki.streams.mockClear();
    await service.lines(me, { before: at(900) });
    expect(loki.streams).toHaveBeenCalledTimes(1);
  });

  it('goes on from a cursor', async () => {
    const { service, loki } = build({ flui: true });
    await service.lines(me, { before: at(60), after: at(120) });
    expect(loki.streams.mock.calls[0][1]).toMatchObject({
      startNs: String(BigInt(at(120)) + 1n),
      endNs: at(60),
    });
  });

  it('goes no further back than what was asked for, whatever the cursor says', async () => {
    const { service, loki } = build({ flui: true });
    const from = '2026-12-30T11:30:00Z';
    await service.lines(me, { from, after: '1' });
    expect(loki.streams.mock.calls[0][1].startNs).toBe(at(1_800));
  });

  it('answers a page that is over without asking for it', async () => {
    const { service, loki } = build({ flui: true });
    const { answer, read } = await service.lines(me, {
      before: at(4_000),
    });
    expect(answer).toMatchObject({ lines: [], before: null });
    expect(read).toBeNull();
    expect(loki.streams).not.toHaveBeenCalled();
  });

  it('says whose data was read, for the record', async () => {
    const { service } = build({
      applications: [app('a2', 'api', 'team-b'), app('a1', 'web', 'team-a')],
      servers: [node as ClusterNodeEntity],
      flui: true,
    });
    const { read } = await service.lines(me, {});
    expect(read).toEqual({ applications: 'a1,a2', flui: 'true' });
  });

  it('refuses a day that does not exist', async () => {
    const { service } = build({});
    await expect(
      service.lines(me, { from: '2026-02-30T25:00:00Z' }),
    ).rejects.toThrow('does not exist');
  });
});

describe('LogsService.overview', () => {
  const applications = [app('a1', 'web', 'team-a'), app('a2', 'api', 'team-a')];
  const metric = (container: string, level: string) => ({
    cluster_id: 'c1',
    namespace: 'team-a',
    container,
    level,
  });

  it('lists every source and charts only the ones asked for', async () => {
    const { service, loki } = build(
      { applications },
      { applications: [applications[0]] },
    );
    const end = NOW / 1_000;
    loki.series.mockResolvedValue([
      { metric: metric('web', 'error'), values: [[end, '3']] },
      { metric: metric('api', 'warn'), values: [[end, '5']] },
      { metric: metric('other', 'error'), values: [[end, '9']] },
    ]);
    const { sources, buckets, step } = await service.overview(me, {});
    expect(step).toBe(60);
    expect(sources.map((s) => [s.name, s.errors, s.warnings])).toEqual([
      ['WEB', 3, 0],
      ['API', 0, 5],
    ]);
    expect(buckets).toHaveLength(60);
    expect(buckets.at(-1)).toEqual({
      at: '2026-12-30T11:59:00.000Z',
      errors: 3,
      warnings: 0,
      others: 0,
    });
  });

  it('counts nothing from before the lines may be shown', async () => {
    const { service, loki } = build({
      applications: [applications[0]],
      linesFrom: new Map([['a1', NOW - 90_000]]),
    });
    loki.series.mockResolvedValue([
      {
        metric: metric('web', 'error'),
        values: [
          [NOW / 1_000 - 60, '7'],
          [NOW / 1_000, '2'],
        ],
      },
    ]);
    const { sources, buckets } = await service.overview(me, {});
    expect(sources[0].errors).toBe(2);
    expect(buckets.at(-2)?.errors).toBe(0);
  });

  it('counts only what is wrong over more than a day, and says who else wrote', async () => {
    const { service, loki } = build({
      applications,
      linesFrom: new Map([['a2', NOW - 3_600_000]]),
    });
    const from = new Date(NOW - 7 * 86_400_000).toISOString();
    loki.writers.mockImplementation((words: string) =>
      Promise.resolve(words.includes('"web"') ? [metric('web', 'info')] : []),
    );
    const { sources, everyLine } = await service.overview(me, { from });
    expect(everyLine).toBe(false);
    expect(sources.map((s) => [s.name, s.wrote])).toEqual([
      ['WEB', true],
      ['API', false],
    ]);
    for (const [words] of loki.series.mock.calls) {
      expect(words).toContain('level=~');
    }
    const starts = loki.writers.mock.calls.map(([words, range]) => [
      words.includes('"api"') ? 'api' : 'web',
      range.startNs,
    ]);
    expect(starts).toContainEqual(['api', at(3_600)]);
    expect(starts).toContainEqual(['web', at(7 * 86_400)]);
  });

  it('counts every line within a day', async () => {
    const { service, loki } = build({ applications });
    const from = new Date(NOW - 86_400_000).toISOString();
    const { everyLine } = await service.overview(me, { from });
    expect(everyLine).toBe(true);
    expect(loki.writers).not.toHaveBeenCalled();
    expect(loki.series.mock.calls[0][0]).not.toContain('level=~');
  });

  it('leaves out of Flui what collects the lines', async () => {
    const { service, loki } = build({ flui: true });
    await service.overview(me, {});
    await service.lines(me, {});
    for (const [words] of [
      ...loki.series.mock.calls,
      ...loki.streams.mock.calls,
    ]) {
      expect(words).toContain('container!~"loki|vmagent"');
    }
  });

  it('moves refused sign-ins from the rest to the warnings', async () => {
    const { service, loki } = build({
      servers: [node as ClusterNodeEntity],
      infrastructure: true,
    });
    loki.series.mockImplementation((words: string) =>
      Promise.resolve([
        {
          metric: { server_id: 'n1', level: 'info' },
          values: [[NOW / 1_000, words.includes('Invalid user') ? '4' : '10']],
        },
      ]),
    );
    const { sources, infrastructure } = await service.overview(me, {});
    expect(infrastructure).toBe(true);
    expect(sources[0]).toMatchObject({ warnings: 4, others: 6, errors: 0 });
  });

  it('moves only what was written as information', async () => {
    const { service, loki } = build({
      servers: [node as ClusterNodeEntity],
      infrastructure: true,
    });
    loki.series.mockImplementation((words: string) =>
      Promise.resolve(
        (words.includes('Invalid user') ? ['4', '3'] : ['10', '3']).map(
          (n, i) => ({
            metric: { server_id: 'n1', level: ['info', 'warning'][i] },
            values: [[NOW / 1_000, n]],
          }),
        ),
      ),
    );
    const { sources } = await service.overview(me, {});
    expect(sources[0]).toMatchObject({ warnings: 7, others: 6 });
  });
});
