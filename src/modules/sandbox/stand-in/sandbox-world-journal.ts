/**
 * The Logs page of the example world: the lines its applications already show
 * on their own pages, in one list. Nothing here is read from the installation.
 */
import type {
  LogEventsDto,
  LogOverviewDto,
  LogSourceDto,
  LogsDto,
} from '../../logs/log.dto';
import {
  LogFloor,
  LogLine,
  grouped,
  isoOf,
  levelOf,
  page,
  stepFor,
} from '../../logs/log-line.core';
import { mark, SandboxStandInQuery } from './sandbox-world-core';
import { exampleApplicationLogs } from './sandbox-world-logs';
import { exampleProblems } from './sandbox-world-app-events';
import { PRODUCTION_APPS, WORKER_ID } from './sandbox-world-pulse';

const HOUR_MS = 3_600_000;
/** What one application's own page reads at once. */
const LINES = 1_000;

const word = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

const sources: LogSourceDto[] = PRODUCTION_APPS.map(({ id, name }) => ({
  kind: 'application',
  id,
  name,
  clusterId: null,
}));

function asked(query?: SandboxStandInQuery): LogSourceDto[] {
  const ids = word(query?.applications)?.split(',');
  if (ids) return sources.filter(({ id }) => ids.includes(id!));
  return word(query?.servers) || word(query?.flui) ? [] : sources;
}

function rangeOf(now: number, query?: SandboxStandInQuery) {
  const at = (value: unknown, otherwise: number) => {
    const parsed = Date.parse(word(value) ?? '');
    return Number.isNaN(parsed) ? otherwise : parsed;
  };
  const to = Math.min(at(query?.to, now), now);
  return { from: Math.min(at(query?.from, to - HOUR_MS), to), to };
}

function written(
  now: number,
  source: LogSourceDto,
  range: { from: number; to: number },
  search?: string,
): LogLine[] {
  const { logs } = exampleApplicationLogs(
    now,
    {
      start: new Date(range.from).toISOString(),
      end: new Date(range.to).toISOString(),
      tail: LINES,
      search,
    },
    { id: source.id! },
  );
  return logs.map(({ timestamp, level, message, pod }) => ({
    ns: String(BigInt(Date.parse(timestamp)) * 1_000_000n),
    at: timestamp,
    source: { ...source, clusterId: null },
    part: pod ?? null,
    level: levelOf(level),
    text: message,
    fields: null,
  }));
}

const serious = ({ level }: LogLine, floor: LogFloor) =>
  floor === 'all' || level === 'error' || level === floor;

export function exampleLogs(now: number, query?: SandboxStandInQuery): LogsDto {
  const range = rangeOf(now, query);
  const cursor = (value: unknown) => {
    const ns = word(value);
    return ns && /^\d{16,19}$/.test(ns) ? Date.parse(isoOf(ns)) : null;
  };
  const to = Math.min(cursor(query?.before) ?? range.to, range.to);
  const from = Math.max((cursor(query?.after) ?? 0) + 1, range.from);
  const limit = Math.min(Math.max(Number(query?.limit) || 200, 10), LINES);
  const floor = (word(query?.level) ?? 'all') as LogFloor;
  const batches = asked(query).map((source) => {
    const all =
      from < to
        ? written(now, source, { from, to: to - 1 }, word(query?.search))
        : [];
    return {
      lines: all.filter((line) => serious(line, floor)),
      oldest: all.at(-1)?.ns ?? null,
      full: all.length >= LINES,
    };
  });
  const { lines, before } = page(batches, limit);
  return mark({
    lines:
      query?.together === 'false'
        ? lines.map((line) => ({ ...line, times: 1, firstAt: line.at }))
        : grouped(lines),
    before,
    newest: lines[0]?.ns ?? null,
    from: new Date(range.from).toISOString(),
    to: new Date(range.to).toISOString(),
  });
}

export function exampleLogOverview(
  now: number,
  query?: SandboxStandInQuery,
): LogOverviewDto {
  const { from, to } = rangeOf(now, query);
  const step = stepFor(from, to);
  const stepMs = step * 1_000;
  const first = Math.floor(from / stepMs) * stepMs;
  const buckets = Array.from(
    { length: Math.ceil((to - first) / stepMs) },
    (_, i) => ({
      at: new Date(first + i * stepMs).toISOString(),
      errors: 0,
      warnings: 0,
      others: 0,
    }),
  );
  const shown = new Set(asked(query).map(({ id }) => id));
  const counted = sources.map((source) => {
    const total = {
      ...source,
      errors: 0,
      warnings: 0,
      others: 0,
      wrote: false,
    };
    for (const { at, level } of written(
      now,
      source,
      { from, to },
      word(query?.search),
    )) {
      const as =
        level === 'error'
          ? 'errors'
          : level === 'warning'
            ? 'warnings'
            : 'others';
      total[as] += 1;
      total.wrote = true;
      const bucket = buckets[Math.floor((Date.parse(at) - first) / stepMs)];
      if (bucket && shown.has(source.id)) bucket[as] += 1;
    }
    return total;
  });
  return mark({
    sources: counted,
    buckets,
    step,
    everyLine: true,
    infrastructure: false,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
  });
}

export function exampleLogEvents(
  now: number,
  query?: SandboxStandInQuery,
): LogEventsDto {
  const { from, to } = rangeOf(now, query);
  const worker = asked(query).find(({ id }) => id === WORKER_ID);
  const { problems } = worker
    ? exampleProblems(now, undefined, { id: WORKER_ID })
    : { problems: [] };
  return mark({
    events: problems
      .filter(
        ({ since }) => Date.parse(since) >= from && Date.parse(since) <= to,
      )
      .map(({ id, since, title, short, means, severity, cause }) => ({
        id,
        kind: 'problem' as const,
        at: since,
        title,
        short,
        detail: means,
        severity,
        cause,
        source: worker!,
      })),
  });
}
