import { ApplicationEntity } from '../applications/entities/application.entity';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { ProblemDto } from '../problems/problem.dto';
import { LogEventsService } from './log-events.service';

const me = { userId: 'u1' } as AuthenticatedUser;
const NOW = Date.parse('2026-12-30T12:00:00Z');
const at = (minutesAgo: number) =>
  new Date(NOW - minutesAgo * 60_000).toISOString();

const app = (id: string, name: string) =>
  ({
    id,
    name,
    slug: name,
    k8sNamespace: 'team-a',
    clusterId: 'c1',
  }) as ApplicationEntity;
const web = app('a1', 'web');
const api = app('a2', 'api');

const problem = (over: Partial<ProblemDto>) =>
  ({
    id: 'p1',
    subjectKind: 'application',
    subjectId: 'a1',
    subjectName: 'web',
    clusterId: 'c1',
    cause: 'crash',
    title: 'web keeps stopping',
    means: 'It starts and stops again.',
    detail: null,
    severity: 'critical',
    since: at(20),
    endedAt: null,
    endIsRough: false,
    ...over,
  }) as ProblemDto;
const onServer = (over: Partial<ProblemDto> = {}) =>
  problem({
    id: 'p2',
    subjectKind: 'server',
    subjectId: null,
    subjectName: 'main-worker-1',
    cause: 'server_memory',
    title: 'main-worker-1 is short of memory',
    ...over,
  });

function build(given: {
  problems?: ProblemDto[];
  infrastructure?: boolean;
  there?: ApplicationEntity[];
  revisions?: object[];
  alerts?: object[];
  writers?: object[];
}) {
  const alerts = { find: jest.fn().mockResolvedValue(given.alerts ?? []) };
  const applications = {
    find: jest.fn().mockResolvedValue(given.there ?? [web, api]),
  };
  const loki = { writers: jest.fn().mockResolvedValue(given.writers ?? []) };
  const service = new LogEventsService(
    {
      list: jest.fn().mockResolvedValue({
        problems: given.problems ?? [],
        infrastructure: given.infrastructure ?? false,
      }),
    } as never,
    { filterReadable: async (_: unknown, apps: unknown) => apps } as never,
    loki as never,
    applications as never,
    { find: jest.fn().mockResolvedValue(given.revisions ?? []) } as never,
    alerts as never,
    {
      find: jest.fn().mockResolvedValue([
        { id: 'n1', serverName: 'main-worker-1', clusterId: 'c1' },
        { id: 'n2', serverName: 'main-worker-2', clusterId: 'c1' },
      ]),
    } as never,
  );
  const titles = async (query = {}) =>
    (await service.between(me, query)).events.map((e) => e.title);
  return { service, titles, alerts, applications, loki };
}

beforeEach(() => jest.useFakeTimers({ now: NOW }));
afterEach(() => jest.useRealTimers());

it('tells the beginning and the end of a problem, newest first', async () => {
  const { titles } = build({ problems: [problem({ endedAt: at(5) })] });
  expect(await titles()).toEqual([
    'Solved: web keeps stopping',
    'web keeps stopping',
  ]);
});

it('leaves out what began before, and an end nobody saw', async () => {
  const { titles } = build({
    problems: [
      problem({ since: at(300), endedAt: at(5) }),
      problem({ id: 'p3', since: at(300), endedAt: at(5), endIsRough: true }),
    ],
  });
  expect(await titles()).toEqual(['Solved: web keeps stopping']);
});

it('never says that a sign-in is solved', async () => {
  const { titles } = build({
    infrastructure: true,
    problems: [
      onServer({ cause: 'server_attempts', title: 'Refused', endedAt: at(1) }),
    ],
  });
  expect(await titles()).toEqual(['Refused']);
});

describe('what was asked for', () => {
  const given = {
    infrastructure: true,
    problems: [
      problem({}),
      onServer(),
      onServer({
        id: 'p4',
        subjectName: 'main-worker-2',
        title: 'main-worker-2 is full',
      }),
      problem({
        id: 'p5',
        subjectKind: 'installation',
        subjectId: null,
        title: 'Flui has no backup',
      }),
    ],
  };

  it('is everything when nothing is named', async () => {
    expect(await build(given).titles()).toHaveLength(4);
  });

  it('is only the server that was named', async () => {
    const { titles, applications } = build(given);
    expect(await titles({ servers: ['n1'] })).toEqual([
      'main-worker-1 is short of memory',
    ]);
    expect(applications.find).not.toHaveBeenCalled();
  });

  it('finds a server by name only within a cluster', async () => {
    const { titles } = build(given);
    const servers = ['main-worker-1'];
    expect(await titles({ servers, clusterId: 'c1' })).toHaveLength(1);
    expect(await titles({ servers })).toEqual([]);
  });

  it('is only Flui, or only an application', async () => {
    expect(await build(given).titles({ flui: true })).toEqual([
      'Flui has no backup',
    ]);
    expect(
      await build({ ...given, there: [web] }).titles({ applications: ['a1'] }),
    ).toEqual(['web keeps stopping']);
  });
});

it('tells changes without what was changed', async () => {
  const { service } = build({
    revisions: [
      {
        id: 'r1',
        applicationId: 'a2',
        eventType: 'restart',
        createdAt: new Date(at(3)),
      },
    ],
  });
  const { events } = await service.between(me, {});
  expect(events).toMatchObject([
    { kind: 'change', title: 'api was restarted', short: 'Restart' },
  ]);
});

describe('the server under an application, for who has only applications', () => {
  const fault = {
    id: 'e1',
    alertname: 'HostMemoryPressure',
    fluiKind: 'node',
    severity: 'critical',
    startsAt: new Date(at(10)),
    clusterId: 'c1',
    nodeInstance: 'main-worker-1',
  };
  const writer = (container: string, hostname: string) => ({
    cluster_id: 'c1',
    namespace: 'team-a',
    container,
    hostname,
  });

  it('had a problem, and neither its name nor what it was is told', async () => {
    const { service } = build({
      alerts: [fault],
      writers: [writer('web', 'main-worker-1'), writer('api', 'main-worker-2')],
    });
    const { events } = await service.between(me, {});
    expect(events).toMatchObject([
      { title: 'The server under web had a problem', source: null },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/main-worker|Memory/);
  });

  it('is not told when none of their applications ran there', async () => {
    const { titles } = build({
      alerts: [fault],
      writers: [writer('web', 'main-worker-2')],
    });
    expect(await titles()).toEqual([]);
  });

  it('is not told twice to who sees the server itself', async () => {
    const { titles, alerts } = build({
      infrastructure: true,
      problems: [onServer()],
      alerts: [fault],
    });
    expect(await titles()).toEqual(['main-worker-1 is short of memory']);
    expect(alerts.find).not.toHaveBeenCalled();
  });
});
