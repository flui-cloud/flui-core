/**
 * The log lines of the example applications.
 *
 * Written from the clock like everything else: asking twice for the same minute
 * gives the same lines, and the worker's lines run out of memory at the moment
 * its chart does.
 */
import {
  AppLogEntryDto,
  AppLogsResponseDto,
  AppLogVolumeResponseDto,
} from '../../observability/dto/app-logs-response.dto';
import { CLUSTER_ID, mark, SandboxStandInQuery } from './sandbox-world-core';
import { requireExampleApp } from './sandbox-world-apps';
import {
  limitMbOf,
  namespaceOf,
  podsOf,
  pulseOf,
  windowOf,
  WORKER_CYCLE_MS,
  WORKER_ID,
} from './sandbox-world-pulse';
import { WorldApp } from './sandbox-world-topology-data';

type Params = Record<string, string | undefined>;
type Line = [level: string, message: string];

const EVERY_MS = 9_000;
const MAX_LINES = 1000;
/** Two days of lines: the most one question reads, whatever window it names. */
export const MAX_BEATS = 19_200;
const MIB = 1024 ** 2;

const pick = <T>(list: readonly T[], tick: number): T =>
  list[(tick * 7919) % list.length];

const LINES: Record<string, readonly Line[]> = {
  storefront: [
    ['info', 'GET / 200 41ms'],
    ['info', 'GET /products/winter-jacket 200 58ms'],
    ['info', 'GET /cart 200 23ms'],
    ['info', 'POST /cart/items 201 37ms'],
    ['info', 'GET /search?q=boots 200 64ms'],
    ['warn', 'GET /products/old-season 404 12ms'],
  ],
  api: [
    ['info', 'GET /v1/products 200 18ms'],
    ['info', 'GET /v1/orders/10482 200 11ms'],
    ['info', 'POST /v1/orders 201 46ms'],
    ['info', 'cache hit products:featured'],
    ['warn', 'slow query 812ms: orders by customer'],
  ],
  postgres: [
    ['info', 'checkpoint starting: time'],
    ['info', 'checkpoint complete: wrote 214 buffers (1.3%)'],
    ['info', 'automatic vacuum of table "shop.public.orders"'],
  ],
  redis: [
    ['info', '100 changes in 300 seconds. Saving...'],
    ['info', 'Background saving terminated with success'],
  ],
  meilisearch: [
    ['info', 'POST /indexes/products/search 200 6ms'],
    ['info', 'finished processing a batch of tasks'],
  ],
  docs: [
    ['info', 'GET / 200'],
    ['info', 'GET /returns 200'],
  ],
  umami: [
    ['info', 'POST /api/send 200'],
    ['info', 'GET /dashboard 200'],
  ],
};

const JOBS = ['order confirmation', 'stock sync', 'invoice', 'image resize'];

function workerLine(app: WorldApp, at: number, tick: number): Line {
  const into = at % WORKER_CYCLE_MS;
  const limit = limitMbOf(app);
  const used = Math.round(pulseOf(app, at).memoryBytes / MIB);
  if (into < EVERY_MS) {
    return [
      'info',
      `Worker started, restart ${pulseOf(app, at).restarts}. Loading the product feed`,
    ];
  }
  if (into >= WORKER_CYCLE_MS - EVERY_MS) {
    return [
      'error',
      `Out of memory: the process reached its limit of ${limit} MiB and was stopped (exit code 137)`,
    ];
  }
  if (used > limit * 0.85) {
    return [
      'warn',
      `Memory at ${used} MiB of ${limit} MiB, feed cache growing`,
    ];
  }
  return tick % 5 === 0
    ? ['info', `Feed cache holds ${used - 60} MiB`]
    : ['info', `Job done: ${pick(JOBS, tick)} #${48_000 + (tick % 9000)}`];
}

/** One line per beat; the worker's beats are counted from its last restart. */
function lineAt(app: WorldApp, tick: number): AppLogEntryDto {
  const at = tick * EVERY_MS;
  const [level, message] =
    app.id === WORKER_ID
      ? workerLine(app, at, tick)
      : pick(LINES[app.slug] ?? LINES.api, tick);
  const pods = podsOf(app);
  return {
    timestamp: new Date(at).toISOString(),
    level,
    message,
    namespace: namespaceOf(app),
    app: app.slug,
    pod: pods[tick % pods.length],
    container: app.slug,
    stream: level === 'error' ? 'stderr' : 'stdout',
  };
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

export function exampleApplicationLogs(
  now: number,
  query?: SandboxStandInQuery,
  params?: Params,
): AppLogsResponseDto {
  const app = requireExampleApp(params);
  const { start, end } = windowOf(now, query, {
    windowMs: 6 * 3_600_000,
    stepMs: 60_000,
  });
  const tail = Math.min(Math.max(Number(query?.tail) || 200, 1), MAX_LINES);
  const search = text(query?.search)?.toLowerCase();
  const levels = text(query?.level)?.toLowerCase().split('|');
  const stream = text(query?.stream);
  const pod = text(query?.pod);
  const first = Math.ceil(start / EVERY_MS);
  const logs: AppLogEntryDto[] = [];
  const floor = Math.max(first, Math.floor(end / EVERY_MS) - MAX_BEATS);
  for (
    let tick = Math.floor(end / EVERY_MS);
    tick >= floor && logs.length < tail;
    tick -= 1
  ) {
    const line = lineAt(app, tick);
    if (search && !line.message.toLowerCase().includes(search)) continue;
    if (levels && !levels.includes(line.level!)) continue;
    if (stream && line.stream !== stream) continue;
    if (pod && line.pod !== pod) continue;
    logs.push(line);
  }
  return mark({
    cluster_id: CLUSTER_ID,
    namespace: namespaceOf(app),
    app: app.slug,
    count: logs.length,
    logs,
    queried_at: new Date(now).toISOString(),
  });
}

export function exampleApplicationLogVolume(
  now: number,
  query?: SandboxStandInQuery,
  params?: Params,
): AppLogVolumeResponseDto {
  const app = requireExampleApp(params);
  const { start, end, step } = windowOf(
    now,
    query,
    { windowMs: 3_600_000, stepMs: 300_000 },
    200,
  );
  const levels = new Map<string, Map<number, number>>();
  const from = Math.max(
    Math.ceil(start / EVERY_MS),
    Math.floor(end / EVERY_MS) - MAX_BEATS,
  );
  for (let tick = from; tick * EVERY_MS <= end; tick += 1) {
    const at = tick * EVERY_MS;
    const bucket = start + Math.floor((at - start) / step) * step;
    const { level = 'info' } = lineAt(app, tick);
    const series = levels.get(level) ?? new Map<number, number>();
    series.set(bucket, (series.get(bucket) ?? 0) + 1);
    levels.set(level, series);
  }
  return mark({
    cluster_id: CLUSTER_ID,
    namespace: namespaceOf(app),
    app: app.slug,
    range_start: new Date(start).toISOString(),
    range_end: new Date(end).toISOString(),
    step: `${Math.round(step / 1000)}s`,
    series: [...levels].map(([level, series]) => ({
      level,
      series: [...series].map(([bucket, count]) => ({
        timestamp: Math.floor(bucket / 1000),
        datetime: new Date(bucket).toISOString(),
        count,
      })),
    })),
    queried_at: new Date(now).toISOString(),
  });
}
