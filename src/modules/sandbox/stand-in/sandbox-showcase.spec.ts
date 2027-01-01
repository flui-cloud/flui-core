import { isUUID } from 'class-validator';
import { PUBLIC_NAME_SERVERS } from '../../infrastructure/clusters/utils/name-servers.core';
import { SANDBOX_ALLOWLIST } from '../constants/sandbox-fence';
import {
  findVisitorStandIn,
  isVisitorReadForReal,
  SHOWCASE_STAND_INS,
  VISITOR_READS_FOR_REAL,
} from './sandbox-showcase';
import { SANDBOX_STAND_INS } from './sandbox-stand-in';
import { exampleTopology } from './sandbox-world-topology';
import {
  exampleApplicationLogs,
  exampleApplicationLogVolume,
  MAX_BEATS,
} from './sandbox-world-logs';
import {
  exampleApplicationMetricsHistory,
  exampleClusterMetrics,
} from './sandbox-world-telemetry';
import {
  exampleApplication,
  exampleApplications,
  exampleApplicationsGrouped,
  exampleRevisions,
} from './sandbox-world-apps';
import { exampleApplicationEvents } from './sandbox-world-app-events';

const NOW = Date.UTC(2026, 11, 25, 12, 34, 56);
const WORKER = { id: 'example-app-4' };
const window = (minutes: number) => ({
  start: new Date(NOW - minutes * 60_000).toISOString(),
  end: new Date(NOW).toISOString(),
});

const REAL_IDENTIFIERS = {
  id: 'example-app-4',
  appId: 'example-app-4',
  clusterId: 'example-cluster-1',
  revisionId: 'example-revision-worker-2',
  namespace: 'default',
  diagnosisId: 'example-diagnosis-1',
};

const paramsFor = (pattern: string) =>
  /clusters\/:id(\/|$)/.test(pattern)
    ? { ...REAL_IDENTIFIERS, id: 'example-cluster-1' }
    : REAL_IDENTIFIERS;

describe('what a visitor of the demo is served', () => {
  it('sorts every read a guest has into example, own session, or refused', () => {
    const refused = SANDBOX_ALLOWLIST.filter(
      (rule) =>
        rule.verbs.includes('GET') &&
        !findVisitorStandIn('GET', rule.pattern, true, {}) &&
        !isVisitorReadForReal(rule.pattern, true),
    ).map((rule) => rule.pattern);
    // A pattern leaves this list only by gaining an example answer. Moving one
    // to VISITOR_READS_FOR_REAL shows this installation to anybody.
    expect(refused).toMatchSnapshot();
  });

  it('reads for real only what names no application, server or other person', () => {
    expect(VISITOR_READS_FOR_REAL).toMatchSnapshot();
    const naming =
      /cluster|application|observab|infrastructure|install|space\/v/;
    expect(VISITOR_READS_FOR_REAL.filter((p) => naming.test(p))).toEqual([]);
  });

  it.each(SHOWCASE_STAND_INS.map((rule) => [rule.pattern, rule] as const))(
    '%s names nothing that exists outside the example',
    async (pattern, rule) => {
      const body = await rule.build(NOW, {}, paramsFor(pattern));
      const text = JSON.stringify(body);
      expect(text).toBeDefined();
      const words = text.split(/[^\w-]+/);
      expect(words.filter((word) => isUUID(word))).toEqual([]);
      const addresses = text.match(/\b\d{1,3}(\.\d{1,3}){3}\b/g) ?? [];
      const example = /^(10\.10\.|203\.0\.113\.)/;
      expect(
        addresses.filter((a) => !example.test(a) && !PUBLIC_NAME_SERVERS[a]),
      ).toEqual([]);
    },
  );

  it('answers alike for an application of somebody else and one that never was', () => {
    const ask = (id: string): string => {
      try {
        exampleApplication(NOW, {}, { id });
        return 'answered';
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(ask('nothing')).not.toBe('answered');
    expect(ask('6f1c2a3e-0000-4000-8000-000000000000')).toBe(ask('nothing'));
  });

  it('keeps the shared stand-ins free of rules that would catch a guest', () => {
    const shared = SANDBOX_STAND_INS.filter((rule) => !rule.onlyFor);
    const visitorOnly = SHOWCASE_STAND_INS.map((rule) => rule.pattern);
    expect(shared.filter((rule) => visitorOnly.includes(rule.pattern))).toEqual(
      [],
    );
  });
});

describe('the example applications', () => {
  const topology = exampleTopology(NOW).apps.filter(
    (app) => app.clusterId === 'example-cluster-1',
  );

  it('are the ones the topology draws', () => {
    expect(
      exampleApplications(NOW)
        .map((app) => app.id)
        .sort(),
    ).toEqual(topology.map((app) => app.id).sort());
  });

  it('group the shop into one row without losing an application', () => {
    const rows = exampleApplicationsGrouped(NOW);
    expect(rows.flatMap((row) => row.components)).toHaveLength(topology.length);
    expect(rows.filter((row) => row.type === 'composed')).toHaveLength(1);
  });

  it('name the active revision among their revisions', () => {
    for (const app of exampleApplications(NOW)) {
      const ids = exampleRevisions(NOW, {}, { id: app.id }).map((r) => r.id);
      expect(ids[0]).toBe(app.activeRevisionId);
    }
  });
});

describe('the application that restarts', () => {
  const history = exampleApplicationMetricsHistory(NOW, window(60), WORKER);
  const logs = exampleApplicationLogs(
    NOW,
    { ...window(60), tail: '1000' },
    WORKER,
  ).logs;
  const stops = logs.filter((line) => line.message.startsWith('Out of memory'));

  it('runs out of memory three times an hour, as the topology says', () => {
    const app = exampleTopology(NOW).apps.find((a) => a.id === WORKER.id);
    expect(app?.statusReason).toContain('3 times in the last hour');
    expect(stops).toHaveLength(3);
  });

  it('writes the line when its chart reaches the limit', () => {
    for (const stop of stops) {
      const before = Date.parse(stop.timestamp);
      const near = history.data_points.filter(
        (p) =>
          p.timestamp * 1000 <= before && p.timestamp * 1000 > before - 90_000,
      );
      expect(near.at(-1)?.memory_utilization_percent).toBeGreaterThan(90);
    }
  });

  it('records the same restarts among its events', () => {
    const { events } = exampleApplicationEvents(
      NOW,
      { type: 'restart' },
      WORKER,
    );
    const first = Date.parse(stops[0].timestamp);
    expect(Math.abs(Number(events[0].createdAt) - first)).toBeLessThan(10_000);
  });

  it('answers the filters the page offers', () => {
    const only = (query: Record<string, string>) =>
      exampleApplicationLogs(NOW, { ...window(60), ...query }, WORKER).logs;
    expect(only({ level: 'error' }).every((l) => l.level === 'error')).toBe(
      true,
    );
    expect(only({ search: 'OUT OF MEMORY' })).toHaveLength(3);
    expect(only({ tail: '5' })).toHaveLength(5);
  });
});

describe('the cost of a question', () => {
  const century = {
    start: '1926-01-01T00:00:00Z',
    end: new Date(NOW).toISOString(),
    step: '1s',
    tail: '100000000',
    search: 'no such words',
  };

  it('is bounded whatever window is asked for', () => {
    expect(
      exampleApplicationMetricsHistory(NOW, century, WORKER).data_points.length,
    ).toBeLessThanOrEqual(721);

    const volume = exampleApplicationLogVolume(NOW, century, WORKER);
    const counted = volume.series
      .flatMap(({ series }) => series)
      .reduce((sum, { count }) => sum + count, 0);
    expect(counted).toBeLessThanOrEqual(MAX_BEATS + 1);

    const oldest = exampleApplicationLogs(
      NOW,
      { ...century, search: 'Out of memory' },
      WORKER,
    ).logs.at(-1);
    expect(NOW - Date.parse(oldest!.timestamp)).toBeLessThanOrEqual(
      2 * 86_400_000 + 9_000,
    );
  });

  it('gives servers the load the topology draws at the same moment', () => {
    const servers = exampleTopology(NOW).servers;
    for (const server of exampleClusterMetrics(NOW).servers) {
      const drawn = servers.find((s) => s.id === server.server_id);
      expect(server.cpu.usage_percent).toBe(drawn?.capacity.usedCpuPct);
    }
  });
});
