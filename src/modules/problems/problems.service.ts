import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  FindOptionsWhere,
  In,
  IsNull,
  LessThanOrEqual,
  MoreThanOrEqual,
  Not,
  Repository,
} from 'typeorm';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationStatus } from '../applications/enums/application-status.enum';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import {
  AlertEventEntity,
  AlertEventStatus,
} from '../observability/entities/alert-event.entity';
import { AlertAudienceService } from '../observability/services/alert-audience.service';
import { CrashDiagnosisEntity } from '../scaling/entities/crash-diagnosis.entity';
import {
  DiagnosisRow,
  Problem,
  Subject,
  inOrder,
  problemsFrom,
} from './problem.core';
import {
  ApplicationProblemsQueryDto,
  ProblemDto,
  ProblemStatus,
  ProblemsDto,
  ProblemsQueryDto,
} from './problem.dto';

/** Read beyond what is shown, because one problem is often written more than once. */
const ROWS = 500;
const SHOWN = 50;
/** An alert that names an application Flui has no row of is about Flui's own parts, or about one deleted since. */
const PLATFORM_NAMESPACES = ['flui-system', 'flui-control'];

type App = Pick<ApplicationEntity, 'id' | 'name' | 'status'> & {
  clusterId: string | null;
};

const ofApp = ({ id, name, clusterId }: App): Subject => ({
  kind: 'application',
  id,
  name,
  clusterId,
});

/** Nobody can reach a stopped application, and nobody expects to. */
const isRest = (
  { cause, endedAt }: Problem,
  status: ApplicationStatus | undefined,
): boolean =>
  status === ApplicationStatus.STOPPED &&
  !endedAt &&
  (cause === 'unreachable' || cause === 'down');

interface During {
  from: number;
  to: number;
}

/** What began before it ended, and was not over before it began. */
function during<T>(
  where: FindOptionsWhere<T>,
  began: keyof T,
  over: keyof T,
  range?: During,
): FindOptionsWhere<T>[] {
  if (!range) return [where];
  const there = { ...where, [began]: LessThanOrEqual(new Date(range.to)) };
  return [
    { ...there, [over]: IsNull() },
    { ...there, [over]: MoreThanOrEqual(new Date(range.from)) },
  ] as FindOptionsWhere<T>[];
}

const ALERT_STATUS: Partial<Record<ProblemStatus, AlertEventStatus>> = {
  open: 'firing',
  over: 'resolved',
};

/** What is wrong, and what was: read from the diagnoses and the alerts, never written. */
@Injectable()
export class ProblemsService {
  constructor(
    @InjectRepository(CrashDiagnosisEntity)
    private readonly diagnoses: Repository<CrashDiagnosisEntity>,
    @InjectRepository(AlertEventEntity)
    private readonly alerts: Repository<AlertEventEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly access: ApplicationAccessService,
    private readonly audience: AlertAudienceService,
  ) {}

  /** The caller may read this application already: the guard of the route asked. */
  async ofApplication(
    applicationId: string,
    query: ApplicationProblemsQueryDto,
  ): Promise<ProblemsDto> {
    const app = await this.apps.findOne({
      where: { id: applicationId },
      select: { id: true, name: true, status: true },
    });
    if (!app) {
      throw new NotFoundException(`Application ${applicationId} not found`);
    }
    // Where it runs is not told to everyone who may read it, and its page says it to who may know.
    return answer(
      await this.ofApps([{ ...app, clusterId: null }]),
      query,
      false,
    );
  }

  async list(
    user: AuthenticatedUser | undefined,
    query: ProblemsQueryDto,
    range?: During,
  ): Promise<ProblemsDto> {
    const status = query.status ?? 'open';
    const [apps, infrastructure] = await Promise.all([
      query.server ? [] : this.readable(user, query.clusterId),
      this.audience.mayHear(user, ''),
    ]);
    const [ofApps, ofServers] = await Promise.all([
      this.ofApps(apps, status, range),
      infrastructure ? this.ofInfrastructure(query, status, range) : [],
    ]);
    return answer(
      inOrder([...ofApps, ...ofServers]),
      { ...query, status },
      infrastructure,
    );
  }

  private async readable(
    user: AuthenticatedUser | undefined,
    clusterId?: string,
  ): Promise<ApplicationEntity[]> {
    if (!user) return [];
    const apps = await this.apps.find({
      where: { deletedAt: IsNull(), ...(clusterId && { clusterId }) },
    });
    return this.access.filterReadable(user, apps);
  }

  private async ofApps(
    apps: readonly App[],
    status: ProblemStatus = 'all',
    range?: During,
  ): Promise<Problem[]> {
    if (!apps.length) return [];
    const byId = new Map(apps.map((app) => [app.id, app]));
    const applicationId = In([...byId.keys()]);
    const resolvedAt = { open: IsNull(), over: Not(IsNull()), all: undefined };
    const alertStatus = ALERT_STATUS[status];
    const [diagnoses, alerts] = await Promise.all([
      this.diagnoses.find({
        where: during<CrashDiagnosisEntity>(
          {
            applicationId,
            ...(resolvedAt[status] && { resolvedAt: resolvedAt[status] }),
          },
          'createdAt',
          'resolvedAt',
          range,
        ),
        select: {
          id: true,
          applicationId: true,
          category: true,
          patternMatchedKey: true,
          severity: true,
          createdAt: true,
          resolvedAt: true,
        },
        order: { createdAt: 'DESC' },
        take: ROWS,
      }),
      this.alerts.find({
        where: during<AlertEventEntity>(
          { applicationId, ...(alertStatus && { status: alertStatus }) },
          'startsAt',
          'endsAt',
          range,
        ),
        order: { startsAt: 'DESC' },
        take: ROWS,
      }),
    ]);
    const problems = problemsFrom(diagnoses, alerts, (row: DiagnosisRow) => {
      const app = byId.get(row.applicationId);
      return app ? ofApp(app) : null;
    });
    return problems.filter(
      (p) => !isRest(p, byId.get(p.subject.id ?? '')?.status),
    );
  }

  private async ofInfrastructure(
    { clusterId, server }: ProblemsQueryDto,
    status: ProblemStatus,
    range?: During,
  ): Promise<Problem[]> {
    const alertStatus = ALERT_STATUS[status];
    const asked = {
      applicationId: IsNull(),
      ...(alertStatus && { status: alertStatus }),
      ...(clusterId && { clusterId }),
      ...(server && { nodeInstance: server }),
    };
    const alerts = await this.alerts.find({
      where: [
        { ...asked, applicationSlug: IsNull() },
        { ...asked, namespace: In(PLATFORM_NAMESPACES) },
      ].flatMap((where) =>
        during<AlertEventEntity>(where, 'startsAt', 'endsAt', range),
      ),
      order: { startsAt: 'DESC' },
      take: ROWS,
    });
    const names = await this.clusterNames(alerts);
    return problemsFrom([], alerts, (row) =>
      placeOf(row as AlertEventEntity, names),
    );
  }

  private async clusterNames(
    alerts: AlertEventEntity[],
  ): Promise<Map<string, string>> {
    const ids = [
      ...new Set(alerts.flatMap((a) => (a.clusterId ? [a.clusterId] : []))),
    ];
    if (!ids.length) return new Map();
    const clusters = await this.clusters.find({
      where: { id: In(ids) },
      select: { id: true, name: true },
    });
    return new Map(clusters.map((c) => [c.id, c.name]));
  }
}

function placeOf(
  { clusterId, nodeInstance, applicationSlug }: AlertEventEntity,
  names: Map<string, string>,
): Subject {
  const cluster = clusterId ?? null;
  if (applicationSlug) {
    return {
      kind: 'installation',
      id: null,
      name: applicationSlug,
      clusterId: cluster,
    };
  }
  if (nodeInstance) {
    return { kind: 'server', id: null, name: nodeInstance, clusterId: cluster };
  }
  return cluster
    ? {
        kind: 'cluster',
        id: cluster,
        name: names.get(cluster) ?? cluster,
        clusterId: cluster,
      }
    : { kind: 'installation', id: null, name: 'Flui', clusterId: null };
}

function answer(
  problems: Problem[],
  { status = 'all', limit = SHOWN }: ApplicationProblemsQueryDto,
  infrastructure: boolean,
): ProblemsDto {
  const wanted = problems.filter(
    (p) => status === 'all' || (status === 'open') === !p.endedAt,
  );
  return {
    problems: wanted.slice(0, limit).map(toDto),
    open: problems.filter((p) => !p.endedAt).length,
    infrastructure,
  };
}

function toDto({ subject, since, endedAt, ...rest }: Problem): ProblemDto {
  return {
    ...rest,
    subjectKind: subject.kind,
    subjectId: subject.id,
    subjectName: subject.name,
    clusterId: subject.clusterId,
    since: since.toISOString(),
    endedAt: endedAt?.toISOString() ?? null,
  };
}
