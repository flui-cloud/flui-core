import {
  logqlCaseInsensitive,
  logqlString,
} from '../observability/utils/logql.util';

export type LogLevel = 'error' | 'warning' | 'info' | 'debug';
/** At least this serious: warnings come with the errors among them. */
export type LogFloor = 'all' | 'warning' | 'error';
export type SourceKind = 'application' | 'server' | 'flui';

export interface LogSource {
  kind: SourceKind;
  /** The application, or the server; null for Flui itself. */
  id: string | null;
  name: string;
  clusterId: string | null;
}

export interface LogLine {
  /** Nanoseconds, as Loki counts them: what a cursor is made of. */
  ns: string;
  at: string;
  source: LogSource;
  /** Which part wrote it: a unit of the server, a part of Flui, a copy of the application. */
  part: string | null;
  level: LogLevel;
  text: string;
  fields: Record<string, string> | null;
}

export interface LineGroup extends LogLine {
  times: number;
  firstAt: string;
}

export type Labels = Record<string, string>;

const LEVELS: Record<string, LogLevel> = {
  fatal: 'error',
  critical: 'error',
  alert: 'error',
  emergency: 'error',
  error: 'error',
  err: 'error',
  warn: 'warning',
  warning: 'warning',
  debug: 'debug',
  trace: 'debug',
};

export const levelOf = (value: string | undefined): LogLevel =>
  LEVELS[(value ?? '').toLowerCase()] ?? 'info';

const NAMES_OF = (...levels: LogLevel[]) =>
  Object.keys(LEVELS)
    .filter((name) => levels.includes(LEVELS[name]))
    .join('|');

const FLOOR_LEVELS: Record<Exclude<LogFloor, 'all'>, string> = {
  warning: NAMES_OF('error', 'warning'),
  error: NAMES_OF('error'),
};

/** The journal calls a refused sign-in plain information. */
export const REFUSED_SIGN_IN =
  '(Connection closed by|Connection reset by|Disconnected from|Disconnecting) (authenticating|invalid) user |Invalid user |Failed (password|publickey|keyboard-interactive/pam) for ';
export const SSH_UNITS = 'sshd|sshd-session';
const REFUSED = new RegExp(REFUSED_SIGN_IN);

const escaped = (value: string) =>
  value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

const oneOf = (label: string, values: Iterable<string>) =>
  `${label}=~${logqlString([...new Set(values)].sort().map(escaped).join('|'))}`;

export interface Workload {
  clusterId: string;
  namespace: string;
  container: string;
}

/**
 * Wider than what was asked: it also matches one application's container in
 * another's namespace. Whoever reads the answer keeps only the exact ones.
 */
export function workloadLabels(workloads: readonly Workload[]): string[] {
  return [
    oneOf(
      'cluster_id',
      workloads.map((w) => w.clusterId),
    ),
    oneOf(
      'namespace',
      workloads.map((w) => w.namespace),
    ),
    oneOf(
      'container',
      workloads.map((w) => w.container),
    ),
  ];
}

export const workloadKey = (w: Workload) =>
  `${w.clusterId}/${w.namespace}/${w.container}`;

export const labelsOf = (label: string, values: Iterable<string>) =>
  oneOf(label, values);

export const noneOf = (label: string, values: Iterable<string>) =>
  oneOf(label, values).replace('=~', '!~');

export function selector(
  labels: readonly string[],
  floor: LogFloor = 'all',
): string {
  const all =
    floor === 'all'
      ? labels
      : [...labels, `level=~${logqlString(FLOOR_LEVELS[floor])}`];
  return `{${all.join(',')}}`;
}

export const searching = (search: string | undefined) =>
  search ? ` |~ ${logqlCaseInsensitive(escaped(search))}` : '';

export const refusedSignIns = (labels: readonly string[]) =>
  `${selector([...labels, `service=~${logqlString(SSH_UNITS)}`])} |~ ${logqlString(REFUSED_SIGN_IN)}`;

const TEXT_KEYS = ['message', 'MESSAGE', 'log_message', 'msg'];
/** Already said elsewhere, or about the collector and not about the line. */
const NOT_FIELDS = new Set(
  'PRIORITY INVOCATION_ID TID level severity lvl timestamp time ts file filename host hostname source_type service namespace app stream cloud_provider kubernetes flags restart'.split(
    ' ',
  ),
);
const NOT_FIELDS_FROM =
  /^(_|SYSLOG_|JOB_|CODE_|pod|container|cluster_|server_|k8s_|flui|raw)/;
const isField = (key: string) =>
  !TEXT_KEYS.includes(key) &&
  !NOT_FIELDS.has(key) &&
  !NOT_FIELDS_FROM.test(key);
const FIELDS_MAX = 24;
const FIELD_LENGTH_MAX = 500;
export const TEXT_MAX = 8_000;

function read(raw: string): { text: string; fields: LogLine['fields'] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { text: raw, fields: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { text: raw, fields: null };
  }
  const row = parsed as Record<string, unknown>;
  const key = TEXT_KEYS.find((k) => typeof row[k] === 'string' && row[k]);
  const fields = Object.entries(row)
    .filter(([k, v]) => isField(k) && v !== null && v !== '')
    .slice(0, FIELDS_MAX)
    .map(([k, v]) => [
      k,
      (typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(
        0,
        FIELD_LENGTH_MAX,
      ),
    ]);
  return {
    text: key ? (row[key] as string) : '',
    fields: fields.length ? Object.fromEntries(fields) : null,
  };
}

export const isoOf = (ns: string) =>
  new Date(Number(BigInt(ns) / 1_000_000n)).toISOString();

const partOf = (source: LogSource, labels: Labels): string | null =>
  ({
    application: labels.pod,
    server: labels.service,
    flui: labels.container,
  })[source.kind] ?? null;

export function lineOf(
  ns: string,
  raw: string,
  labels: Labels,
  source: LogSource,
): LogLine {
  const { text, fields } = read(raw);
  const level = levelOf(labels.level);
  const refused =
    source.kind === 'server' && level === 'info' && REFUSED.test(text);
  return {
    ns,
    at: isoOf(ns),
    source,
    part: partOf(source, labels),
    level: refused ? 'warning' : level,
    text: text.slice(0, TEXT_MAX).trimEnd(),
    fields,
  };
}

/** On a server long numbers are ports and processes. In an application they may be the number of an order. */
const likeness = ({ source, part, level, text }: LogLine) =>
  [
    source.kind,
    source.id,
    source.kind === 'application' ? '' : part,
    level,
    source.kind === 'server' ? text.replaceAll(/\b\d{4,}\b/g, '#') : text,
  ].join('\u0000');

const TOGETHER_MS = 10 * 60_000;

/** The same line again within ten minutes is one, with how many times. Newest first, as they come. */
export function grouped(lines: readonly LogLine[]): LineGroup[] {
  const out: LineGroup[] = [];
  const last = new Map<string, LineGroup>();
  for (const line of lines) {
    const key = likeness(line);
    const group = last.get(key);
    if (group && Date.parse(group.at) - Date.parse(line.at) <= TOGETHER_MS) {
      group.times += 1;
      group.firstAt = line.at;
      continue;
    }
    const fresh = { ...line, times: 1, firstAt: line.at };
    last.set(key, fresh);
    out.push(fresh);
  }
  return out;
}

export const newestFirst = (a: LogLine, b: LogLine) => {
  const [x, y] = [BigInt(a.ns), BigInt(b.ns)];
  if (x === y) return 0;
  return x < y ? 1 : -1;
};

export interface Batch {
  lines: LogLine[];
  /** What Loki returned, before anything was left out. */
  oldest: string | null;
  full: boolean;
}

/**
 * One page out of several answers. An answer that was cut short says nothing
 * about what is older than its last line, so the page stops there. Lines of the
 * same instant are never split between two pages.
 */
export function page(
  batches: readonly Batch[],
  limit: number,
): { lines: LogLine[]; before: string | null } {
  let floor = 0n;
  for (const { full, oldest } of batches) {
    if (full && oldest && BigInt(oldest) > floor) floor = BigInt(oldest);
  }
  const known = batches
    .flatMap((b) => b.lines)
    .filter((line) => BigInt(line.ns) >= floor)
    .sort(newestFirst);
  let lines = known.slice(0, limit);
  let next = floor;
  if (known.length > limit) {
    next = BigInt(lines.at(-1)!.ns);
  }
  if (next === 0n) return { lines, before: null };
  const whole = lines.filter((line) => BigInt(line.ns) > next);
  if (whole.length === 0) return { lines, before: String(next) };
  lines = whole;
  return { lines, before: String(next + 1n) };
}

const STEPS = [10, 30, 60, 300, 900, 1_800, 3_600, 10_800, 21_600];
/** One more than an hour of minutes: a range is a moment longer than it was asked. */
export const BUCKETS_MAX = 61;

export const stepFor = (fromMs: number, toMs: number): number =>
  STEPS.find((s) => (toMs - fromMs) / 1_000 / s <= BUCKETS_MAX) ??
  STEPS.at(-1)!;
