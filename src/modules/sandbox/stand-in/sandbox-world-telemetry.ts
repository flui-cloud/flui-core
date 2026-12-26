/** Metrics of the example cluster: its servers, its applications, the fleet tile. */
import {
  AppMetricsDto,
  ClusterAppsMetricsHistoryResponseDto,
  ClusterAppsMetricsResponseDto,
  SingleAppMetricsHistoryResponseDto,
  SingleAppMetricsResponseDto,
} from '../../observability/dto/application-metrics.dto';
import {
  FLEET_WINDOWS,
  FleetWindow,
} from '../../fleet/utils/fleet-metrics.aggregate';
import {
  CLUSTER_ID,
  CLUSTER_NAME,
  MACHINES,
  mark,
  PROVIDER,
  SandboxStandInQuery,
} from './sandbox-world-core';
import { requireExampleApp } from './sandbox-world-apps';
import {
  limitMbOf,
  namespaceOf,
  podsOf,
  PRODUCTION_APPS,
  pulseOf,
  windowOf,
  WORKER_ID,
} from './sandbox-world-pulse';
import {
  WORLD_SERVERS,
  WorldApp,
  WorldServer,
} from './sandbox-world-topology-data';

type Params = Record<string, string | undefined>;

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const HOUR = 3_600_000;
const HISTORY = { windowMs: HOUR, stepMs: 60_000 };

/** Where a server is read from, which is how the interface pairs it with its reading. */
const instanceOf = (server: WorldServer): string =>
  `${MACHINES.find((m) => m.id === server.id)?.privateIp}:9100`;

export const iso = (at: number): string => new Date(at).toISOString();
export const round1 = (n: number): number => Math.round(n * 10) / 10;
const percent = (part: number, whole: number): number =>
  round1((part / whole) * 100);

const SERVERS = WORLD_SERVERS.filter((s) => s.clusterId === CLUSTER_ID);
const DISK_GB: Record<string, number> = { cx33: 80, cx43: 160 };
const DISK_USED = 0.31;

export const drift = (at: number, period: number, index: number): number =>
  Math.sin((2 * Math.PI * at) / period + index);

/** The same swing the topology draws on a server, so the two never disagree. */
function loadOf(server: WorldServer, at: number) {
  const index = WORLD_SERVERS.indexOf(server);
  return {
    cpu: round1(server.used.cpu * 100 + 4 * drift(at, 240_000, index)),
    memory: round1(server.used.mem * 100 + 1.5 * drift(at, 300_000, index)),
    disk: round1((DISK_USED + index * 0.03) * 100),
    networkIn: Math.round(180_000 * (1 + 0.3 * drift(at, 180_000, index))),
    networkOut: Math.round(420_000 * (1 + 0.3 * drift(at, 180_000, index))),
  };
}

const share = (total: number, used: number) => ({
  total_bytes: total,
  used_bytes: Math.round((total * used) / 100),
  available_bytes: Math.round(total * (1 - used / 100)),
  usage_percent: used,
});

export function exampleClusterMetrics(now: number) {
  return mark({
    cluster_id: CLUSTER_ID,
    timestamp: iso(now),
    servers: SERVERS.map((server) => {
      const load = loadOf(server, now);
      const cores = (server.cpuCores * load.cpu) / 100;
      return {
        instance: instanceOf(server),
        server_id: server.id,
        cpu: { usage_percent: load.cpu, cores: server.cpuCores },
        memory: share(server.ramMb * MIB, load.memory),
        disk: share(DISK_GB[server.serverType] * GIB, load.disk),
        network: { bytes_in: load.networkIn, bytes_out: load.networkOut },
        system: {
          load: {
            load1: round1(cores),
            load5: round1(cores * 0.96),
            load15: round1(cores * 0.92),
          },
          uptime_seconds: 25 * 24 * 3600 + Math.floor((now % HOUR) / 1000),
        },
      };
    }),
  });
}

const steps = (start: number, end: number, step: number): number[] => {
  const points: number[] = [];
  for (let at = start; at <= end; at += step) points.push(at);
  return points;
};

export const range = (now: number, query?: SandboxStandInQuery) => {
  const { start, end, step } = windowOf(now, query, HISTORY);
  return {
    points: steps(start, end, step),
    said: {
      range_start: iso(start),
      range_end: iso(end),
      step: `${Math.round(step / 1000)}s`,
      queried_at: iso(now),
    },
  };
};

const stamp = (at: number) => ({
  timestamp: Math.floor(at / 1000),
  datetime: iso(at),
});

export function exampleClusterMetricsHistory(
  now: number,
  query?: SandboxStandInQuery,
) {
  const { points, said } = range(now, query);
  return mark({
    cluster_id: CLUSTER_ID,
    ...said,
    servers: SERVERS.map((server) => ({
      instance: instanceOf(server),
      server_id: server.id,
      data_points: points.map((at) => {
        const load = loadOf(server, at);
        return {
          ...stamp(at),
          cpu_percent: load.cpu,
          memory_percent: load.memory,
          disk_percent: load.disk,
          network_in: load.networkIn,
          network_out: load.networkOut,
        };
      }),
    })),
  });
}

export function exampleClusterHealth(now: number) {
  const targets = SERVERS.map((server) => ({
    instance: instanceOf(server),
    server_id: server.id,
    category: 'node',
    is_up: true,
    is_stale: false,
    last_scrape_timestamp: Math.floor(now / 1000) - 12,
    data_age_seconds: 12,
  }));
  return mark({
    cluster_id: CLUSTER_ID,
    status: 'healthy',
    summary: {
      total_targets: targets.length,
      healthy: targets.length,
      unhealthy: 0,
      stale: 0,
    },
    targets,
    checked_at: iso(now),
  });
}

/** What an application uses across its replicas, and what each of them does. */
function readingOf(app: WorldApp, at: number) {
  const cpuLimit = (app.cpuM * 2) / 1000;
  const memLimit = limitMbOf(app) * MIB;
  const replicas = podsOf(app).map((pod, index) => {
    const pulse = pulseOf(app, at, index);
    return {
      pod,
      pulse,
      cpuPercent: percent(pulse.cpuCores, cpuLimit),
      memoryPercent: percent(pulse.memoryBytes, memLimit),
    };
  });
  const sum = (of: (r: (typeof replicas)[number]) => number) =>
    replicas.reduce((total, r) => total + of(r), 0);
  const count = replicas.length;
  return {
    replicas,
    count,
    cpu: Number(sum((r) => r.pulse.cpuCores).toFixed(4)),
    cpuLimit: cpuLimit * count,
    memory: sum((r) => r.pulse.memoryBytes),
    memLimit: memLimit * count,
    receive: sum((r) => r.pulse.receiveRate),
    transmit: sum((r) => r.pulse.transmitRate),
    restarts: sum((r) => r.pulse.restarts),
  };
}

function appMetrics(app: WorldApp, now: number): AppMetricsDto {
  const reading = readingOf(app, now);
  const hourly = app.id === WORKER_ID ? 3 : 0;
  return {
    app_id: app.id,
    app_name: app.name,
    namespace: namespaceOf(app),
    cpu: {
      usage_cores: reading.cpu,
      requests_cores: (app.cpuM / 1000) * reading.count,
      limits_cores: reading.cpuLimit,
      utilization_percent: percent(reading.cpu, reading.cpuLimit),
    },
    memory: {
      usage_bytes: reading.memory,
      requests_bytes: app.ramMb * MIB * reading.count,
      limits_bytes: reading.memLimit,
      utilization_percent: percent(reading.memory, reading.memLimit),
    },
    network: {
      receive_bytes_rate: reading.receive,
      transmit_bytes_rate: reading.transmit,
    },
    volume: null,
    status: {
      replicas_desired: reading.count,
      replicas_ready: reading.count,
      replicas_unavailable: 0,
      ready_ratio: 1,
      up: 1,
      restart_total: reading.restarts,
      restart_rate_1h: hourly,
    },
    pods: [{ phase: 'Running', count: reading.count }],
    replicas: reading.replicas.map((r) => ({
      pod: r.pod,
      cpu: {
        usage_cores: r.pulse.cpuCores,
        requests_cores: app.cpuM / 1000,
        limits_cores: (app.cpuM * 2) / 1000,
        utilization_percent: r.cpuPercent,
      },
      memory: {
        usage_bytes: r.pulse.memoryBytes,
        requests_bytes: app.ramMb * MIB,
        limits_bytes: limitMbOf(app) * MIB,
        utilization_percent: r.memoryPercent,
      },
      network: {
        receive_bytes_rate: r.pulse.receiveRate,
        transmit_bytes_rate: r.pulse.transmitRate,
      },
      status: {
        ready: 1,
        phase: 'Running',
        restart_total: r.pulse.restarts,
        restart_rate_1h: hourly,
      },
    })),
  } as AppMetricsDto;
}

const appHistory = (app: WorldApp, points: number[]) =>
  points.map((at) => {
    const reading = readingOf(app, at);
    return {
      ...stamp(at),
      cpu_usage_cores: reading.cpu,
      cpu_utilization_percent: percent(reading.cpu, reading.cpuLimit),
      cpu_throttled_percent: 0,
      memory_usage_bytes: reading.memory,
      memory_utilization_percent: percent(reading.memory, reading.memLimit),
      network_receive_rate: reading.receive,
      network_transmit_rate: reading.transmit,
      replicas_desired: reading.count,
      replicas_ready: reading.count,
      restart_total: reading.restarts,
      replicas: reading.replicas.map((r) => ({
        pod: r.pod,
        cpu_usage_cores: r.pulse.cpuCores,
        cpu_utilization_percent: r.cpuPercent,
        memory_usage_bytes: r.pulse.memoryBytes,
        memory_utilization_percent: r.memoryPercent,
        network_receive_rate: r.pulse.receiveRate,
        network_transmit_rate: r.pulse.transmitRate,
        restart_total: r.pulse.restarts,
      })),
    };
  });

export const named = (app: WorldApp) => ({
  app_id: app.id,
  app_name: app.name,
  namespace: namespaceOf(app),
  cluster_id: CLUSTER_ID,
});

export function exampleApplicationMetrics(
  now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
): SingleAppMetricsResponseDto {
  const app = requireExampleApp(params);
  return mark({
    ...named(app),
    metrics: appMetrics(app, now),
    queried_at: iso(now),
  });
}

export function exampleApplicationMetricsHistory(
  now: number,
  query?: SandboxStandInQuery,
  params?: Params,
): SingleAppMetricsHistoryResponseDto {
  const app = requireExampleApp(params);
  const { points, said } = range(now, query);
  return mark({
    ...named(app),
    ...said,
    data_points: appHistory(app, points),
  });
}

export function exampleApplicationsMetrics(
  now: number,
): ClusterAppsMetricsResponseDto {
  return mark({
    cluster_id: CLUSTER_ID,
    applications: PRODUCTION_APPS.map((app) => appMetrics(app, now)),
    queried_at: iso(now),
  });
}

export function exampleApplicationsMetricsHistory(
  now: number,
  query?: SandboxStandInQuery,
): ClusterAppsMetricsHistoryResponseDto {
  const { points, said } = range(now, query);
  return mark({
    cluster_id: CLUSTER_ID,
    ...said,
    applications: PRODUCTION_APPS.map((app) => ({
      app_id: app.id,
      app_name: app.name,
      namespace: namespaceOf(app),
      data_points: appHistory(app, points),
    })),
  });
}

/** Nothing fires but the worker's memory, which is what its page is there to show. */
export function exampleApplicationAlerts(
  now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
) {
  requireExampleApp(params);
  return mark({ alerts: [], firing: 0, queried_at: iso(now) });
}

export function exampleHealthChecks(
  now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
) {
  const app = requireExampleApp(params);
  return mark({
    app_id: app.id,
    readiness: 0,
    readiness_busy: 0,
    liveness: 0,
    startup: 0,
    restarts_by_liveness: 0,
    last_failure_at: null,
    read: true,
  });
}

export function exampleCapacityAdvice(
  now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
) {
  const app = requireExampleApp(params);
  const reading = readingOf(app, now);
  const short = app.id === WORKER_ID;
  return mark({
    app_id: app.id,
    advice: short ? 'watch_memory' : 'none',
    sentence: short
      ? 'It keeps reaching its memory limit: more memory helps, another copy does not.'
      : 'It has the room it needs.',
    reasons: short
      ? ['It was stopped 3 times in the last hour for memory']
      : [],
    desired: reading.count,
    ready: reading.count,
    measures: {
      throttled_percent: 0,
      cpu_percent: percent(reading.cpu, reading.cpuLimit),
      memory_percent: percent(reading.memory, reading.memLimit),
      readiness_failures: 0,
      restarts_by_liveness: 0,
    },
    next_copy: null,
    thresholds: {
      window_minutes: 15,
      throttled_percent: 40,
      cpu_percent: 90,
      memory_percent: 90,
      readiness_failures: 3,
    },
  });
}

function fleetPoint(at: number) {
  const loads = SERVERS.map((server) => loadOf(server, at));
  const sum = (of: (l: (typeof loads)[number]) => number) =>
    loads.reduce((total, load) => total + of(load), 0);
  const mean = (of: (l: (typeof loads)[number]) => number) =>
    round1(sum(of) / loads.length);
  return {
    timestamp: iso(at),
    cpuPercent: mean((l) => l.cpu),
    memoryPercent: mean((l) => l.memory),
    diskPercent: mean((l) => l.disk),
    networkInBytesPerSecond: sum((l) => l.networkIn),
    networkOutBytesPerSecond: sum((l) => l.networkOut),
    nodes: SERVERS.length,
  };
}

export function exampleFleetMetrics(now: number, query?: SandboxStandInQuery) {
  const asked = typeof query?.window === 'string' ? query.window : '3h';
  const window = (asked in FLEET_WINDOWS ? asked : '3h') as FleetWindow;
  const { seconds, step, stepSeconds } = FLEET_WINDOWS[window];
  const end = now;
  const start = end - seconds * 1000;
  const series = steps(start, end, stepSeconds * 1000).map(fleetPoint);
  const current = fleetPoint(now);
  const reading = { nodesReporting: SERVERS.length, current, series };
  return mark({
    window,
    step,
    rangeStart: iso(start),
    rangeEnd: iso(end),
    queriedAt: iso(now),
    fleet: { clustersTotal: 1, clustersReporting: 1, ...reading },
    clusters: [
      {
        clusterId: CLUSTER_ID,
        name: CLUSTER_NAME,
        provider: PROVIDER,
        clusterType: 'workload',
        status: 'ready',
        metrics: 'reporting',
        lastSampleAt: iso(now),
        ...reading,
      },
    ],
  });
}
