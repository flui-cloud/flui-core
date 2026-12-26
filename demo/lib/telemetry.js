'use strict';
const { APPS, CLUSTER, MIB } = require('./world');
const { DISK_USED, knownPods, placement, KEPT_MB } = require('./fleet');

const EXAMPLE_CLUSTER = 'example-cluster-1';
const round1 = (n) => Math.round(n * 10) / 10;

/** Answered from the example world with the ids of this demo. Every other read of an application goes to Flui. */
const FROM_EXAMPLE = [
  '/applications/:id/events',
  '/applications/:id/availability',
  '/applications/:id/backup-protection',
  '/applications/:id/release',
  '/applications/:id/revisions',
  '/applications/:id/revisions/:revisionId',
  '/applications/:id/crash-diagnoses',
  '/applications/:id/crash-diagnoses/:diagnosisId',
  '/observability/applications/:id/logs',
  '/observability/applications/:id/logs/volume',
  '/observability/applications/:id/metrics',
  '/observability/applications/:id/metrics/history',
  '/observability/applications/:id/traffic',
  '/observability/applications/:id/traffic/history',
  '/observability/applications/:id/alerts',
  '/observability/applications/:id/health-checks',
  '/observability/applications/:id/capacity-advice',
];

const segments = (path) => path.split('/').filter(Boolean);

function match(pattern, path) {
  const a = segments(pattern);
  const b = segments(path);
  if (a.length !== b.length) return null;
  const params = {};
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].startsWith(':')) params[a[i].slice(1)] = decodeURIComponent(b[i]);
    else if (a[i] !== b[i]) return null;
  }
  return params;
}

/** How busy a server is: what its applications ask for, and more while more visitors are simulated. */
function loadOf(state, master, serverIndex, at) {
  const { machines, pods } = placement(state, master, at);
  const m = machines[serverIndex];
  if (!m) return null;
  const waiting = pods.some((p) => !p.server);
  const askedMb = m.type.memory * 1024 - KEPT_MB - m.memMb;
  const askedCpu = m.type.cores * 1000 - m.cpuM;
  const drift = Math.sin(at / 97_000 + serverIndex) * 2.2;
  const cpu = Math.min(
    97,
    (askedCpu / (m.type.cores * 1000)) * (state.loadedAt(at) ? 95 : 48) +
      (waiting ? 34 : 0) +
      drift,
  );
  const memory = Math.min(
    97,
    ((askedMb * 0.88 + KEPT_MB) / (m.type.memory * 1024)) * 100 + drift / 3,
  );
  return {
    m,
    cpu: round1(Math.max(2, cpu)),
    memory: round1(memory),
    disk: round1(100 * (m.control ? DISK_USED.control : DISK_USED.worker)),
    network: Math.round(askedCpu * 260 * (state.loadedAt(at) ? 2.4 : 1)),
  };
}

/** All the servers together, weighed by their size. */
function busy(state, master, now) {
  const all = placement(state, master, now).machines.map((_, i) =>
    loadOf(state, master, i, now),
  );
  const weighed = (of, size) =>
    round1(
      all.reduce((sum, l) => sum + of(l) * size(l.m.type), 0) /
        all.reduce((sum, l) => sum + size(l.m.type), 0),
    );
  return {
    cpu: weighed(
      (l) => l.cpu,
      (t) => t.cores,
    ),
    memory: weighed(
      (l) => l.memory,
      (t) => t.memory,
    ),
  };
}

const share = (total, percent) => ({
  total_bytes: total,
  used_bytes: Math.round((total * percent) / 100),
  available_bytes: Math.round((total * (100 - percent)) / 100),
  usage_percent: percent,
});

/** @param servers what Flui itself lists for the cluster, so ids and names agree everywhere. */
function clusterMetrics(state, master, servers, now) {
  const { machines } = placement(state, master, now);
  return {
    cluster_id: CLUSTER,
    timestamp: new Date(now).toISOString(),
    servers: machines.flatMap((machine, i) => {
      const row = servers.find((s) => s.name === machine.name);
      if (!row) return [];
      const load = loadOf(state, master, i, now);
      const cores = (machine.type.cores * load.cpu) / 100;
      return [
        {
          instance: `${machine.ip}:9100`,
          server_id: row.id,
          cpu: { usage_percent: load.cpu, cores: machine.type.cores },
          memory: share(machine.type.memory * 1024 * MIB, load.memory),
          disk: share(machine.type.disk * 1024 * MIB, load.disk),
          network: {
            bytes_in: load.network,
            bytes_out: Math.round(load.network * 1.8),
          },
          system: {
            load: {
              load1: round1(cores),
              load5: round1(cores * 0.96),
              load15: round1(cores * 0.9),
            },
            uptime_seconds: Math.max(
              1,
              Math.floor((now - machine.since) / 1000),
            ),
          },
        },
      ];
    }),
  };
}

function clusterMetricsHistory(state, master, servers, now, query, windowOf) {
  const { start, end, step } = windowOf(
    now,
    Object.fromEntries(query),
    { windowMs: 3 * 3_600_000, stepMs: 60_000 },
    240,
  );
  const points = [];
  for (let at = start; at <= end; at += step) points.push(at);
  const { machines } = placement(state, master, now);
  return {
    cluster_id: CLUSTER,
    range_start: new Date(start).toISOString(),
    range_end: new Date(end).toISOString(),
    step: `${Math.round(step / 1000)}s`,
    servers: machines.flatMap((machine, i) => {
      const row = servers.find((s) => s.name === machine.name);
      if (!row) return [];
      return [
        {
          instance: `${machine.ip}:9100`,
          server_id: row.id,
          data_points: points
            .filter((at) => at >= machine.since)
            .map((at) => {
              const load = loadOf(state, master, i, at);
              return (
                load && {
                  timestamp: Math.floor(at / 1000),
                  datetime: new Date(at).toISOString(),
                  cpu_percent: load.cpu,
                  memory_percent: load.memory,
                  disk_percent: load.disk,
                  network_in: load.network,
                  network_out: Math.round(load.network * 1.8),
                }
              );
            })
            .filter(Boolean),
        },
      ];
    }),
  };
}

/** Every server and application that runs is measured, so each one is a target that answers. */
function clusterHealth(state, master, servers, now) {
  const { machines, pods } = placement(state, master, now);
  const target = (instance, category, server_id) => ({
    instance,
    ...(server_id ? { server_id } : {}),
    category,
    is_up: true,
    is_stale: false,
    last_scrape_timestamp: Math.floor(now / 1000) - 6,
    data_age_seconds: 6,
  });
  const targets = [
    ...machines.map((m) =>
      target(
        `${m.ip}:9100`,
        'SYSTEM',
        servers.find((s) => s.name === m.name)?.id,
      ),
    ),
    ...APPS.filter((app) => pods.some((p) => p.app === app && p.server)).map(
      (app) => target(`${app.slug}:${app.port}`, 'APP'),
    ),
  ];
  return {
    cluster_id: CLUSTER,
    status: 'HEALTHY',
    summary: {
      total_targets: targets.length,
      healthy: targets.length,
      unhealthy: 0,
      stale: 0,
    },
    targets,
    checked_at: new Date(now).toISOString(),
  };
}

/** @param world Core's own example world, bundled by `build-world.js`: the same charts and log lines, for the same applications. */
function telemetry({ state, master, world, listServers }) {
  const { windowOf } = world;
  for (const app of APPS)
    knownPods.set(app.id, world.podsOf(world.findExampleApp(app.example)));
  const toExample = new Map([
    [CLUSTER, EXAMPLE_CLUSTER],
    ...APPS.map((a) => [a.id, a.example]),
  ]);
  const toDemo = new Map(
    [...toExample].map(([demo, example]) => [example, demo]),
  );
  const translate = (text, table) =>
    [...table].reduce((out, [from, to]) => out.replaceAll(from, to), text);

  /** The answer for a read the simulation makes up, or undefined when Flui answers it itself. */
  return async function read(path, query) {
    const now = state.now();
    const cluster =
      match('/observability/clusters/:id/metrics', path) ??
      match('/observability/clusters/:id/metrics/history', path);
    if (cluster?.id === CLUSTER) {
      const servers = await listServers();
      return path.endsWith('/history')
        ? clusterMetricsHistory(state, master, servers, now, query, windowOf)
        : clusterMetrics(state, master, servers, now);
    }
    if (match('/observability/clusters/:id/health', path)?.id === CLUSTER)
      return clusterHealth(state, master, await listServers(), now);
    const every =
      /^\/observability\/clusters\/([^/]+)\/applications\/metrics(\/history)?$/.exec(
        path,
      );
    if (every?.[1] === CLUSTER) {
      const each = APPS.map((app) =>
        fromExample(
          `/observability/applications/${app.id}/metrics${every[2] ?? ''}`,
          query,
          now,
        ),
      );
      return {
        cluster_id: CLUSTER,
        applications: each.map((a) => a.metrics ?? a),
        queried_at: new Date(now).toISOString(),
      };
    }
    const versions = match('/applications/:id/available-versions', path);
    if (versions && toExample.has(versions.id)) {
      const { slug } = APPS.find((a) => a.id === versions.id);
      return {
        applicationId: versions.id,
        sourceType: 'docker_image',
        currentImageRef: `demo/${slug}:1.0.0`,
        versions: [],
        nextPage: null,
        allowedVersions: null,
      };
    }
    return fromExample(path, query, now);
  };

  function fromExample(path, query, now) {
    for (const pattern of FROM_EXAMPLE) {
      const params = match(pattern, path);
      if (!params) continue;
      if (!toExample.has(params.id)) return undefined;
      const mine = Object.fromEntries(
        Object.entries(params).map(([k, v]) => [k, toExample.get(v) ?? v]),
      );
      const rule = world.findVisitorStandIn('GET', pattern, true, mine);
      if (!rule) return undefined;
      return JSON.parse(
        translate(
          JSON.stringify(rule.build(now, Object.fromEntries(query), mine)),
          toDemo,
        ),
      );
    }
    return undefined;
  }
}

module.exports = {
  busy,
  telemetry,
  clusterMetrics,
  clusterMetricsHistory,
  match,
  FROM_EXAMPLE,
};
