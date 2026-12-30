import { Injectable } from '@nestjs/common';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { ClusterNodeEntity } from '../infrastructure/clusters/entities/cluster-node.entity';
import {
  HOST_LOG_SOURCES,
  LokiQueryService,
} from '../observability/services/loki-query.service';
import {
  Batch,
  Labels,
  LogFloor,
  LogLevel,
  LogSource,
  grouped,
  labelsOf,
  levelOf,
  lineOf,
  page,
  refusedSignIns,
  searching,
  selector,
  stepFor,
  workloadKey,
  workloadLabels,
  noneOf,
} from './log-line.core';
import {
  LogBucketDto,
  LogOverviewDto,
  LogScopeQueryDto,
  LogsDto,
  LogsQueryDto,
} from './log.dto';
import { nsOf, rangeOf, workloadOf } from './log-range';
import { LogReach, LogReachService } from './log-reach.service';

export const FLUI_NAMESPACES = ['flui-system', 'flui-control'];
/** They collect lines and metrics, and write about each reading: every look at the logs would add to them. */
const COLLECTORS = ['loki', 'vmagent'];
/** Past this, counting plain lines takes Loki longer than anybody waits. */
const EVERY_LINE_MS = 25 * 3_600_000;
/** A query names this many applications at most: each one is up to eight series. */
const TOGETHER = 60;
const LIMIT = 200;

type Source = (labels: Labels) => LogSource | null;

/** One thing to ask Loki, and whose each answer is. */
interface Question {
  labels: string[];
  by: string[];
  source: Source;
  /** Servers: their refused sign-ins are written as plain information. */
  server?: boolean;
  /** In milliseconds: what is older is not theirs to see. */
  notBefore?: number;
}

interface Counts {
  errors: number;
  warnings: number;
  others: number;
}

const FLUI: LogSource = {
  kind: 'flui',
  id: null,
  name: 'Flui',
  clusterId: null,
};

const keyOf = ({ kind, id }: LogSource) => `${kind}/${id ?? ''}`;

const ofServer = (node: ClusterNodeEntity): LogSource => ({
  kind: 'server',
  id: node.id,
  name: node.serverName,
  clusterId: node.clusterId,
});

const ofApplication = (app: ApplicationEntity): LogSource => ({
  kind: 'application',
  id: app.id,
  name: app.name,
  clusterId: app.clusterId,
});

function chunks<T>(all: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < all.length; i += TOGETHER) {
    out.push(all.slice(i, i + TOGETHER));
  }
  return out;
}

const COUNTED_AS: Record<LogLevel, keyof Counts> = {
  error: 'errors',
  warning: 'warnings',
  info: 'others',
  debug: 'others',
};

/** What was written on the installation, by whoever may read it, in one place. */
@Injectable()
export class LogsService {
  constructor(
    private readonly loki: LokiQueryService,
    private readonly reach: LogReachService,
  ) {}

  async lines(
    user: AuthenticatedUser,
    query: LogsQueryDto,
  ): Promise<{ answer: LogsDto; read: Record<string, string> | null }> {
    const { from, to } = rangeOf(query);
    const reach = await this.reach.of(user, query);
    const floor = query.level ?? 'all';
    const limit = query.limit ?? LIMIT;
    const { applications, flui } = reach;
    const start = startOf(from, query.after);
    const endNs = query.before ?? nsOf(to);
    const asked = questionsOf(reach, query.clusterId).flatMap((question) => {
      const startNs = later(start, nsOf(question.notBefore ?? 0));
      // Loki refuses a range with nothing in it, and here it is only a page that is over.
      if (BigInt(startNs) >= BigInt(endNs)) return [];
      return wordsOf(question, floor, query.search).map((words) => ({
        question,
        words,
        range: { startNs, endNs, limit },
      }));
    });
    const batches = await Promise.all(
      asked.map(({ question, words, range }) =>
        this.batch(words, question, range),
      ),
    );
    const { lines, before } = page(batches.map(once), limit);
    return {
      answer: {
        lines:
          query.together === false
            ? lines.map((line) => ({ ...line, times: 1, firstAt: line.at }))
            : grouped(lines),
        before,
        newest: lines[0]?.ns ?? null,
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
      },
      read: asked.length ? readOf(applications, flui) : null,
    };
  }

  /** How much each source wrote, and when: counted only over what this person may read. */
  async overview(
    user: AuthenticatedUser,
    query: LogScopeQueryDto,
  ): Promise<LogOverviewDto> {
    const { from, to } = rangeOf(query);
    const [all, asked] = await Promise.all([
      this.reach.all(user, query.clusterId),
      this.reach.of(user, query),
    ]);
    const step = stepFor(from, to);
    const stepMs = step * 1_000;
    const first = Math.floor(from / stepMs) * stepMs;
    const last = Math.ceil(to / stepMs) * stepMs;
    const range = {
      startNs: nsOf(first + stepMs),
      endNs: nsOf(last),
      stepSeconds: step,
    };

    const everyLine = to - from <= EVERY_LINE_MS;
    const sources = new Map(
      sourcesOf(all).map((source) => [
        keyOf(source),
        { ...source, errors: 0, warnings: 0, others: 0, wrote: false },
      ]),
    );
    const shown = new Set(sourcesOf(asked).map(keyOf));
    const buckets = new Map<number, LogBucketDto>();
    for (let at = first; at < last; at += stepMs) {
      buckets.set(at, {
        at: new Date(at).toISOString(),
        errors: 0,
        warnings: 0,
        others: 0,
      });
    }
    const linesFrom = new Map([...all.linesFrom, ...asked.linesFrom]);
    const count = (
      source: LogSource,
      endsAt: number,
      as: keyof Counts,
      n: number,
    ) => {
      const since = linesFrom.get(source.id ?? '') ?? 0;
      if (endsAt * 1_000 - stepMs < since) return;
      const total = sources.get(keyOf(source));
      if (total) {
        total[as] += n;
        if (n > 0) total.wrote = true;
      }
      const bucket = buckets.get(endsAt * 1_000 - stepMs);
      if (bucket && shown.has(keyOf(source))) bucket[as] += n;
    };

    await Promise.all(
      questionsOf(together(all, asked), query.clusterId).flatMap((question) => [
        this.counted(question, query.search, range, everyLine, count),
        ...(question.server
          ? [
              this.countedAsRefused(
                question,
                query.search,
                range,
                everyLine,
                count,
              ),
            ]
          : []),
        ...(everyLine
          ? []
          : [
              this.whoWrote(question, from, to, (source) => {
                const total = sources.get(keyOf(source));
                if (total) total.wrote = true;
              }),
            ]),
      ]),
    );
    return {
      sources: [...sources.values()],
      buckets: [...buckets.values()],
      step,
      everyLine,
      infrastructure: all.infrastructure,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
    };
  }

  private async batch(
    words: string,
    { source }: Question,
    range: { startNs: string; endNs: string; limit: number },
  ): Promise<Batch> {
    const streams = await this.loki.streams(words, range);
    let raw = 0;
    let oldest: string | null = null;
    const lines = streams.flatMap(({ stream, values }) => {
      const whose = source(stream);
      raw += values.length;
      return values.flatMap(([ns, text]) => {
        if (oldest === null || BigInt(ns) < BigInt(oldest)) oldest = ns;
        return whose ? [lineOf(ns, text, stream, whose)] : [];
      });
    });
    return { lines, oldest, full: raw >= range.limit };
  }

  private async counted(
    { labels, by, source }: Question,
    search: string | undefined,
    range: { startNs: string; endNs: string; stepSeconds: number },
    everyLine: boolean,
    count: (s: LogSource, at: number, as: keyof Counts, n: number) => void,
  ): Promise<void> {
    const words = `sum by (${[...by, 'level'].join(', ')}) (count_over_time(${selector(labels, everyLine ? 'all' : 'warning')}${searching(search)} [${range.stepSeconds}s]))`;
    for (const { metric, values } of await this.loki.series(words, range)) {
      const whose = source(metric);
      if (!whose) continue;
      const as = COUNTED_AS[levelOf(metric.level)];
      for (const [at, n] of values) count(whose, at, as, Number(n));
    }
  }

  private async countedAsRefused(
    { labels, by, source }: Question,
    search: string | undefined,
    range: { startNs: string; endNs: string; stepSeconds: number },
    everyLine: boolean,
    count: (s: LogSource, at: number, as: keyof Counts, n: number) => void,
  ): Promise<void> {
    const words = `sum by (${[...by, 'level'].join(', ')}) (count_over_time(${refusedSignIns(labels)}${searching(search)} [${range.stepSeconds}s]))`;
    for (const { metric, values } of await this.loki.series(words, range)) {
      const whose = source(metric);
      if (!whose || COUNTED_AS[levelOf(metric.level)] !== 'others') continue;
      for (const [at, n] of values) {
        count(whose, at, 'warnings', Number(n));
        if (everyLine) count(whose, at, 'others', -Number(n));
      }
    }
  }

  /** The labels of who wrote cost Loki next to nothing, whatever the range. */
  private async whoWrote(
    { labels, source, notBefore }: Question,
    from: number,
    to: number,
    wrote: (source: LogSource) => void,
  ): Promise<void> {
    const since = Math.max(from, notBefore ?? 0);
    if (since >= to) return;
    const writers = await this.loki.writers(selector(labels), {
      startNs: nsOf(since),
      endNs: nsOf(to),
    });
    for (const writer of writers) {
      const whose = source(writer);
      if (whose) wrote(whose);
    }
  }
}

/** A cursor goes on from a line, and never further back than what was asked for. */
function startOf(from: number, after: string | undefined): string {
  return later(nsOf(from), after ? String(BigInt(after) + 1n) : '0');
}

const later = (a: string, b: string) => (BigInt(a) > BigInt(b) ? a : b);

/** Whose data was read, for the record: those of a server name no application. */
function readOf(
  applications: readonly ApplicationEntity[],
  flui: boolean,
): Record<string, string> | null {
  if (!applications.length && !flui) return null;
  const ids = applications.map((app) => app.id).sort();
  return {
    ...(ids.length && { applications: ids.join(',') }),
    ...(flui && { flui: 'true' }),
  };
}

const sourcesOf = (reach: LogReach): LogSource[] => [
  ...reach.applications.map(ofApplication),
  ...reach.servers.map(ofServer),
  ...(reach.flui ? [FLUI] : []),
];

/** An application on display is read when it is named, and is in no list. */
function together(all: LogReach, asked: LogReach): LogReach {
  const listed = new Set(all.applications.map((app) => app.id));
  return {
    ...all,
    applications: [
      ...all.applications,
      ...asked.applications.filter((app) => !listed.has(app.id)),
    ],
  };
}

function questionsOf(
  { applications, linesFrom, servers, flui }: LogReach,
  clusterId?: string,
): Question[] {
  const bySince = new Map<number, ApplicationEntity[]>();
  for (const app of applications) {
    const since = linesFrom.get(app.id) ?? 0;
    bySince.set(since, [...(bySince.get(since) ?? []), app]);
  }
  const alike = [...bySince].flatMap(([since, apps]) =>
    chunks(apps).map((some) => ({ since, some })),
  );
  const questions: Question[] = alike.map(({ since, some }) => {
    const whose = new Map(
      some.map((app) => [workloadKey(workloadOf(app)), ofApplication(app)]),
    );
    return {
      labels: workloadLabels(some.map(workloadOf)),
      notBefore: since,
      by: ['cluster_id', 'namespace', 'container'],
      source: ({ cluster_id, namespace, container }) =>
        whose.get(
          workloadKey({ clusterId: cluster_id, namespace, container }),
        ) ?? null,
    };
  });
  for (const some of chunks(servers)) {
    const whose = new Map(some.map((node) => [node.id, ofServer(node)]));
    questions.push({
      labels: [
        labelsOf('server_id', whose.keys()),
        labelsOf('source_type', HOST_LOG_SOURCES),
      ],
      by: ['server_id'],
      source: ({ server_id }) => whose.get(server_id) ?? null,
      server: true,
    });
  }
  if (flui) {
    questions.push({
      labels: [
        labelsOf('namespace', FLUI_NAMESPACES),
        noneOf('container', COLLECTORS),
        ...(clusterId ? [labelsOf('cluster_id', [clusterId])] : []),
      ],
      by: [],
      source: () => FLUI,
    });
  }
  return questions;
}

function wordsOf(
  { labels, server }: Question,
  floor: LogFloor,
  search: string | undefined,
): string[] {
  const words = [`${selector(labels, floor)}${searching(search)}`];
  if (server && floor === 'warning') {
    words.push(`${refusedSignIns(labels)}${searching(search)}`);
  }
  return words;
}

/** The same line can answer two questions: a refused sign-in some systems do mark as a warning. */
function once(batch: Batch, index: number, all: readonly Batch[]): Batch {
  if (index === 0) return batch;
  const seen = new Set(
    all.slice(0, index).flatMap((b) => b.lines.map(identity)),
  );
  return { ...batch, lines: batch.lines.filter((l) => !seen.has(identity(l))) };
}

const identity = ({
  ns,
  source,
  text,
}: {
  ns: string;
  source: LogSource;
  text: string;
}) => `${ns}/${keyOf(source)}/${text}`;
