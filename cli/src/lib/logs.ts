import chalk from 'chalk';
import { when } from './alert-history';

export interface LogSourceView {
  kind: 'application' | 'server' | 'flui';
  id: string | null;
  name: string;
  clusterId: string | null;
  errors: number;
  warnings: number;
  others: number;
}

export interface LogLineView {
  ns: string;
  at: string;
  firstAt: string;
  times: number;
  source: Pick<LogSourceView, 'kind' | 'id' | 'name'>;
  part: string | null;
  level: 'error' | 'warning' | 'info' | 'debug';
  text: string;
}

export interface LogEventView {
  id: string;
  kind: 'problem' | 'solved' | 'change';
  at: string;
  title: string;
  detail: string | null;
  severity: string;
}

export interface LogsView {
  lines: LogLineView[];
  before: string | null;
  newest: string | null;
  events?: LogEventView[];
}

export interface OverviewView {
  sources: LogSourceView[];
  infrastructure: boolean;
}

/** The part of a query that says whose lines: names as a person types them. */
export function scopeOf(
  names: readonly string[],
  sources: readonly LogSourceView[],
): Record<string, string> {
  const applications: string[] = [];
  const servers: string[] = [];
  let flui = false;
  for (const name of names) {
    const same = (s: LogSourceView) =>
      s.name.toLowerCase() === name.toLowerCase() || s.id === name;
    const found = sources.filter(same);
    if (!found.length) {
      throw new Error(
        `Nothing called "${name}" that you may read. See what there is with: flui logs --sources`,
      );
    }
    for (const { kind, id } of found) {
      if (kind === 'flui') flui = true;
      else if (id) (kind === 'server' ? servers : applications).push(id);
    }
  }
  return {
    ...(applications.length && { applications: applications.join(',') }),
    ...(servers.length && { servers: servers.join(',') }),
    ...(flui && { flui: 'true' }),
  };
}

/** Servers with that name: two clusters can each have one. */
export function serversNamed(
  name: string,
  sources: readonly LogSourceView[],
): LogSourceView[] {
  const servers = sources.filter(({ kind }) => kind === 'server');
  const ids = scopeOf([name], servers).servers.split(',');
  return servers.filter(({ id }) => ids.includes(id!));
}

const LEVEL: Record<LogLineView['level'], (text: string) => string> = {
  error: chalk.red,
  warning: chalk.yellow,
  info: (text) => text,
  debug: chalk.dim,
};
const LABEL = { error: 'ERROR', warning: 'WARN', info: 'INFO', debug: 'DEBUG' };

const clock = (iso: string) => iso.replace('T', ' ').slice(0, 19);

/** Written by programs, so nothing in it may move the cursor or change the colours of the terminal. */
export const plain = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replaceAll(
    /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
    '',
  );

export function lineText(line: LogLineView): string {
  const level = LEVEL[line.level](LABEL[line.level].padEnd(5));
  const again = line.times > 1 ? chalk.dim(` (${line.times} times)`) : '';
  return `${chalk.dim(clock(line.at))} ${level} ${chalk.cyan(plain(line.source.name))} ${plain(line.text)}${again}`;
}

const MARK: Record<LogEventView['kind'], string> = {
  problem: chalk.red('●'),
  solved: chalk.green('●'),
  change: chalk.blue('●'),
};

export function eventText({ kind, at, title, detail }: LogEventView): string {
  const more = detail ? chalk.dim(` ${plain(detail)}`) : '';
  return `${chalk.dim(clock(at))} ${MARK[kind]} ${chalk.bold(plain(title))}${more}`;
}

/** Lines and what happened meanwhile, oldest first, as a terminal is read. */
export function logsText({ lines, events = [], before }: LogsView): string {
  if (!lines.length && !events.length) {
    return 'Nothing here. Go further back with --since, or name other sources.';
  }
  const since = before ? lines.at(-1)?.at : undefined;
  const rows = [
    ...lines.map((line) => ({ at: line.at, text: lineText(line) })),
    ...events
      .filter((event) => !since || event.at >= since)
      .map((event) => ({ at: event.at, text: eventText(event) })),
  ];
  const text = rows
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((row) => row.text)
    .join('\n');
  return before
    ? `${chalk.dim('There are earlier lines: ask for more with -n.')}\n${text}`
    : text;
}

const LATE_NS = 5_000_000_000n;
const PAGE = '1000';
/** Between two readings; a terminal shows nobody more than this. */
const PAGES = 5;

export interface FollowQuery {
  after?: string;
  before?: string;
  limit?: string;
}

/**
 * Lines reach the store a moment after they are written and not in order, so
 * each reading goes back a few seconds and leaves out what was printed.
 */
export class Following {
  private printed = new Set<string>();
  private newest: bigint | null = null;
  private begun = false;

  get after(): string | undefined {
    return this.newest === null ? undefined : String(this.newest - LATE_NS);
  }

  /**
   * Everything since the last reading, a page at a time. The first is only the
   * end of what is there, as it is without --follow.
   */
  async next(
    read: (query: FollowQuery) => Promise<LogsView>,
  ): Promise<{ lines: LogLineView[]; skipped: boolean }> {
    if (!this.begun) {
      const { lines } = await read({});
      this.begun = true;
      return { lines: this.fresh(lines), skipped: false };
    }
    const { after } = this;
    const lines: LogLineView[] = [];
    let before: string | undefined;
    for (let page = 0; page < PAGES; page++) {
      const view = await read({ after, before, limit: PAGE });
      lines.push(...view.lines);
      before = view.before ?? undefined;
      if (!before) break;
    }
    return { lines: this.fresh(lines), skipped: !!before };
  }

  fresh(lines: readonly LogLineView[]): LogLineView[] {
    const out = lines
      .filter((line) => !this.printed.has(keyOf(line)))
      .sort((a, b) => (BigInt(a.ns) < BigInt(b.ns) ? -1 : 1));
    for (const { ns } of lines) {
      if (this.newest === null || BigInt(ns) > this.newest) {
        this.newest = BigInt(ns);
      }
    }
    this.printed = new Set(lines.map(keyOf));
    return out;
  }
}

const keyOf = ({ ns, source, text }: LogLineView) =>
  `${ns}/${source.id ?? source.kind}/${text}`;

export interface SignInsView {
  server: { name: string };
  from: string;
  to: string;
  refused: number;
  refusedThenIn: boolean;
  addresses: { address: string; times: number }[];
  names: { name: string; times: number }[];
  accepted: {
    user: string;
    address: string;
    withCertificate: boolean;
    times: number;
    lastAt: string;
  }[];
  daysWithRefusals: number;
  partial: boolean;
}

const often = (times: number) => (times === 1 ? 'once' : `${times} times`);

export function signInsText(seen: SignInsView): string {
  const people = seen.accepted.filter((s) => !s.withCertificate);
  const flui = seen.accepted
    .filter((s) => s.withCertificate)
    .reduce((n, s) => n + s.times, 0);
  const verdict = seen.refusedThenIn
    ? chalk.red('An address that was refused also got in. Check it now.')
    : 'Nobody who was refused got in.';
  return [
    `${chalk.bold(seen.server.name)}: ${seen.refused}${seen.partial ? ' or more' : ''} refused, ${when(seen.from)} to ${when(seen.to)} UTC. ${seen.refused ? verdict : ''}`.trimEnd(),
    ...section(
      'From',
      seen.addresses.map((a) => `${plain(a.address)}  ${often(a.times)}`),
    ),
    ...section(
      'Names tried',
      seen.names.map((n) => `${plain(n.name)}  ${often(n.times)}`),
    ),
    ...section('Got in', [
      ...people.map(
        (s) =>
          `${plain(s.user)} from ${plain(s.address)}  ${often(s.times)}, last ${when(s.lastAt)} UTC`,
      ),
      ...(flui ? [`Flui itself  ${often(flui)}`] : []),
    ]),
    '',
    `Refused on ${seen.daysWithRefusals} of the last 7 days.`,
  ].join('\n');
}

const section = (title: string, rows: string[]) =>
  rows.length ? ['', chalk.bold(title), ...rows.map((r) => `  ${r}`)] : [];
