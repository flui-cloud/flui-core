/**
 * How the example applications behave over time: the one source the metrics, the
 * logs, the events and the topology's warning are all read from.
 *
 * Every figure is a function of the clock. The worker's memory climbs to its
 * limit every twenty minutes and it is restarted there, so the chart, the log
 * line and the restart counter a person compares always tell the same story.
 */
import {
  PRODUCTION,
  WORLD_APPS,
  WorldApp,
} from './sandbox-world-topology-data';

export const WORKER_ID = 'example-app-4';
export const WORKER_CYCLE_MS = 20 * 60_000;

const MIB = 1024 ** 2;
const DAY_MS = 24 * 3_600_000;

export const PRODUCTION_APPS: WorldApp[] = WORLD_APPS.filter(
  (app) => app.clusterId === PRODUCTION,
);

export const findExampleApp = (id?: string): WorldApp | undefined =>
  PRODUCTION_APPS.find((app) => app.id === id);

export const limitMbOf = (app: WorldApp): number =>
  app.limitMb ?? app.ramMb * 2;

/** Which restart of the worker a moment falls after. */
export const workerCycle = (at: number): number =>
  Math.floor(at / WORKER_CYCLE_MS);

const wave = (at: number, periodMs: number, phase: number): number =>
  Math.sin((2 * Math.PI * at) / periodMs + phase);

/** Busier at midday than at night, the way a shop's traffic is. */
const daytime = (at: number): number =>
  0.5 + 0.5 * Math.sin(((at % DAY_MS) / DAY_MS - 0.375) * 2 * Math.PI);

const phaseOf = (app: WorldApp): number => app.id.length + app.ramMb / 97;

export interface Pulse {
  cpuCores: number;
  memoryBytes: number;
  receiveRate: number;
  transmitRate: number;
  restarts: number;
}

/** What one replica of an application is using at a moment. */
export function pulseOf(app: WorldApp, at: number, replica = 0): Pulse {
  const phase = phaseOf(app) + replica;
  const busy = 0.25 + 0.35 * daytime(at) + 0.06 * wave(at, 420_000, phase);
  const memoryMb =
    app.id === WORKER_ID
      ? 110 +
        (limitMbOf(app) - 112) * ((at % WORKER_CYCLE_MS) / WORKER_CYCLE_MS)
      : app.ramMb * (0.74 + 0.06 * wave(at, 1_260_000, phase));
  return {
    cpuCores: Number(((app.cpuM / 1000) * busy).toFixed(4)),
    memoryBytes: Math.round(memoryMb * MIB),
    receiveRate: Math.round(app.cpuM * 90 * busy),
    transmitRate: Math.round(app.cpuM * 210 * busy),
    restarts: app.id === WORKER_ID ? workerCycle(at) % 1000 : 0,
  };
}

const SUFFIX = 'bcdfghjklmnpqrstvwxz2456789';

/** A pod's name, shaped like a real one and the same on every read. */
function podName(app: WorldApp, index: number): string {
  if (app.workload === 'statefulset') return `${app.slug}-${index}`;
  const seed = phaseOf(app) * 1000 + index * 37;
  const letters = (count: number, salt: number) =>
    Array.from(
      { length: count },
      (_, i) =>
        SUFFIX[Math.floor(seed * (i + 3) + salt * (i + 1)) % SUFFIX.length],
    ).join('');
  return `${app.slug}-${letters(9, 11 - index * 37)}-${letters(5, 5)}`;
}

export const podsOf = (app: WorldApp): string[] =>
  Array.from(
    { length: Object.values(app.on).reduce((sum, n) => sum + n, 0) },
    (_, index) => podName(app, index),
  );

export { exampleNamespaceOf as namespaceOf } from './sandbox-world-topology-data';

/** The window a request asked for, capped so that no question is expensive. */
export function windowOf(
  now: number,
  query: Record<string, unknown> | undefined,
  fallback: { windowMs: number; stepMs: number },
  maxPoints = 720,
): { start: number; end: number; step: number } {
  const at = (key: string) => {
    const raw = query?.[key];
    const parsed = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
    return Number.isNaN(parsed) ? null : parsed;
  };
  const end = Math.min(at('end') ?? now, now);
  const start = Math.min(at('start') ?? end - fallback.windowMs, end);
  const asked = stepMsOf(query?.step) ?? fallback.stepMs;
  return {
    start,
    end,
    step: Math.max(asked, Math.ceil((end - start) / maxPoints), 1000),
  };
}

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000 };

function stepMsOf(raw: unknown): number | null {
  const match = typeof raw === 'string' ? /^(\d{1,6})([smh])$/.exec(raw) : null;
  return match ? Number(match[1]) * UNIT_MS[match[2]] : null;
}
