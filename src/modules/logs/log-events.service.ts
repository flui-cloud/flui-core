import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, In, IsNull, Not, Repository } from 'typeorm';
import { AppRevisionEntity } from '../applications/entities/app-revision.entity';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { AppEventType } from '../applications/enums/app-event-type.enum';
import { ApplicationCategory } from '../applications/enums/application-category.enum';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { ClusterNodeEntity } from '../infrastructure/clusters/entities/cluster-node.entity';
import { topicOf } from '../observability/emails/email-topics';
import { AlertEventEntity } from '../observability/entities/alert-event.entity';
import { LokiQueryService } from '../observability/services/loki-query.service';
import { ProblemDto } from '../problems/problem.dto';
import { ProblemsService } from '../problems/problems.service';
import { selector, workloadKey, workloadLabels } from './log-line.core';
import { Range, nsOf, rangeOf, workloadOf } from './log-range';
import { LogEventDto, LogEventsDto, LogEventsQueryDto } from './log.dto';

const ROWS = 500;
const SHOWN = 200;

/** After the name, and on its own next to a chart. */
const CHANGES: Partial<Record<AppEventType, [says: string, short: string]>> = {
  [AppEventType.DEPLOY]: ['was updated', 'Update'],
  [AppEventType.ROLLBACK]: ['went back to an earlier version', 'Rollback'],
  [AppEventType.SCALE]: ['changed how many copies it runs', 'Copies'],
  [AppEventType.RESOURCE_UPDATE]: ['got new CPU and memory limits', 'Limits'],
  [AppEventType.CONFIG_UPDATE]: ['got a new configuration', 'Configuration'],
  [AppEventType.RESTART]: ['was restarted', 'Restart'],
  [AppEventType.START]: ['was started', 'Start'],
  [AppEventType.STOP]: ['was stopped', 'Stop'],
};

/** Somebody signing in, or trying to, is news and not a state that ends. */
const NEVER_OVER = new Set(['server_attempts', 'server_access']);

const within = (at: string | null, { from, to }: Range) =>
  !!at && Date.parse(at) >= from && Date.parse(at) <= to;

/** What happened while the lines were written: problems, their end, and changes. */
@Injectable()
export class LogEventsService {
  private readonly logger = new Logger(LogEventsService.name);

  constructor(
    private readonly problems: ProblemsService,
    private readonly access: ApplicationAccessService,
    private readonly loki: LokiQueryService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(AppRevisionEntity)
    private readonly revisions: Repository<AppRevisionEntity>,
    @InjectRepository(AlertEventEntity)
    private readonly alerts: Repository<AlertEventEntity>,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
  ) {}

  async between(
    user: AuthenticatedUser,
    query: LogEventsQueryDto,
  ): Promise<LogEventsDto> {
    const range = rangeOf(query);
    const everything =
      !query.applications && !query.servers && query.flui === undefined;
    const [apps, told] = await Promise.all([
      this.readable(user, query),
      this.problems.list(
        user,
        { status: 'all', limit: ROWS, clusterId: query.clusterId },
        range,
      ),
    ]);
    const servers = told.infrastructure ? await this.serversOf(query) : [];
    const [changes, under] = await Promise.all([
      this.changesOf(apps, range),
      told.infrastructure ? [] : this.under(apps, range),
    ]);
    const wanted = new Set(apps.map((app) => app.id));
    const events = [
      ...told.problems
        .filter((problem) =>
          problem.subjectKind === 'application'
            ? wanted.has(problem.subjectId ?? '')
            : everything || concerns(problem, query, servers),
        )
        .flatMap((problem) => eventsOf(problem, range, servers)),
      ...changes,
      ...under,
    ];
    return {
      events: events
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
        .slice(0, SHOWN),
    };
  }

  private async readable(
    user: AuthenticatedUser,
    { applications, servers, flui, clusterId }: LogEventsQueryDto,
  ): Promise<ApplicationEntity[]> {
    if (!applications && (servers || flui !== undefined)) return [];
    const there = await this.applications.find({
      where: {
        deletedAt: IsNull(),
        category: Not(ApplicationCategory.SYSTEM),
        ...(applications && { id: In(applications) }),
        ...(clusterId && { clusterId }),
      },
    });
    return this.access.filterReadable(user, there);
  }

  private serversOf({
    clusterId,
  }: LogEventsQueryDto): Promise<ClusterNodeEntity[]> {
    return this.nodes.find({ where: clusterId ? { clusterId } : {} });
  }

  private async changesOf(
    apps: readonly ApplicationEntity[],
    { from, to }: Range,
  ): Promise<LogEventDto[]> {
    if (!apps.length) return [];
    const byId = new Map(apps.map((app) => [app.id, app]));
    const rows = await this.revisions.find({
      where: {
        applicationId: In([...byId.keys()]),
        eventType: In(Object.keys(CHANGES)),
        createdAt: Between(new Date(from), new Date(to)),
      },
      select: {
        id: true,
        applicationId: true,
        eventType: true,
        createdAt: true,
      },
      order: { createdAt: 'DESC' },
      take: SHOWN,
    });
    return rows.flatMap(({ id, applicationId, eventType, createdAt }) => {
      const app = byId.get(applicationId);
      const change = CHANGES[eventType];
      if (!app || !change) return [];
      const [says, short] = change;
      return [
        {
          id,
          kind: 'change' as const,
          at: createdAt.toISOString(),
          title: `${app.name} ${says}`,
          short,
          detail: null,
          severity: 'info',
          cause: null,
          source: {
            kind: 'application' as const,
            id: app.id,
            name: app.name,
            clusterId: null,
          },
        },
      ];
    });
  }

  /**
   * Whoever has only applications is told that the server under them had a
   * problem, because it explains theirs, and not which server or what it was.
   */
  private async under(
    apps: readonly ApplicationEntity[],
    { from, to }: Range,
  ): Promise<LogEventDto[]> {
    if (!apps.length) return [];
    const rows = await this.alerts.find({
      where: {
        applicationId: IsNull(),
        applicationSlug: IsNull(),
        nodeInstance: Not(IsNull()),
        clusterId: In([...new Set(apps.map((app) => app.clusterId))]),
        startsAt: Between(new Date(from), new Date(to)),
      },
      order: { startsAt: 'DESC' },
      take: SHOWN,
    });
    const faults = rows.filter(
      (row) => topicOf(row) === 'servers' && row.severity === 'critical',
    );
    if (!faults.length) return [];
    const on = await this.whereTheyRan(apps, { from, to });
    return faults.flatMap(({ id, startsAt, clusterId, nodeInstance }) => {
      const names = on.get(`${clusterId}/${nodeInstance}`);
      if (!names) return [];
      return [
        {
          id,
          kind: 'problem' as const,
          at: startsAt.toISOString(),
          title: `The server under ${inWords([...names])} had a problem`,
          short: 'Its server had a problem',
          detail: null,
          severity: 'warning',
          cause: null,
          source: null,
        },
      ];
    });
  }

  private async whereTheyRan(
    apps: readonly ApplicationEntity[],
    { from, to }: Range,
  ): Promise<Map<string, Set<string>>> {
    const names = new Map(
      apps.map((app) => [workloadKey(workloadOf(app)), app.name]),
    );
    const on = new Map<string, Set<string>>();
    try {
      const writers = await this.loki.writers(
        selector(workloadLabels(apps.map(workloadOf))),
        { startNs: nsOf(from), endNs: nsOf(to) },
      );
      for (const { cluster_id, namespace, container, hostname } of writers) {
        const name = names.get(
          workloadKey({ clusterId: cluster_id, namespace, container }),
        );
        if (!name) continue;
        const server = `${cluster_id}/${hostname}`;
        on.set(server, (on.get(server) ?? new Set()).add(name));
      }
    } catch (error) {
      this.logger.warn(
        `Where applications ran is unknown: ${(error as Error).message}`,
      );
    }
    return on;
  }
}

/** A problem of what is not an application, next to the servers or to Flui. */
function concerns(
  { subjectKind, subjectName, clusterId }: ProblemDto,
  { servers, flui, clusterId: within }: LogEventsQueryDto,
  known: readonly ClusterNodeEntity[],
): boolean {
  if (subjectKind === 'installation') return !!flui;
  const chosen = known.filter(
    (node) =>
      servers?.includes(node.id) ||
      (within && servers?.includes(node.serverName)),
  );
  return chosen.some(
    (node) =>
      node.clusterId === clusterId &&
      (subjectKind === 'cluster' || node.serverName === subjectName),
  );
}

function sourceOf(
  { subjectKind, subjectId, subjectName, clusterId }: ProblemDto,
  servers: readonly ClusterNodeEntity[],
): LogEventDto['source'] {
  if (subjectKind === 'application') {
    return {
      kind: 'application',
      id: subjectId,
      name: subjectName,
      clusterId: null,
    };
  }
  if (subjectKind === 'installation') {
    return { kind: 'flui', id: null, name: 'Flui', clusterId };
  }
  const server = servers.find(
    (node) => node.clusterId === clusterId && node.serverName === subjectName,
  );
  return {
    kind: 'server',
    id: server?.id ?? null,
    name: subjectName,
    clusterId,
  };
}

function eventsOf(
  problem: ProblemDto,
  range: Range,
  servers: readonly ClusterNodeEntity[],
): LogEventDto[] {
  const { id, title, short, detail, means, severity, cause, since } = problem;
  const { endedAt, endIsRough } = problem;
  const source = sourceOf(problem, servers);
  const out: LogEventDto[] = [];
  if (within(since, range)) {
    out.push({
      id,
      kind: 'problem',
      at: since,
      title,
      short,
      detail: detail ?? means,
      severity,
      cause,
      source,
    });
  }
  if (within(endedAt, range) && !endIsRough && !NEVER_OVER.has(cause)) {
    out.push({
      id: `${id}:solved`,
      kind: 'solved',
      at: endedAt!,
      title: `Solved: ${title}`,
      short: 'Solved',
      detail: null,
      severity: 'info',
      cause,
      source,
    });
  }
  return out;
}

function inWords(names: readonly string[]): string {
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]} and ${names.length - 1} more of your apps`;
}
