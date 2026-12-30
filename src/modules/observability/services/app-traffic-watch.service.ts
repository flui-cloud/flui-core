import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import {
  AlertEventsService,
  IncomingAlert,
  OpenAlert,
} from './alert-events.service';
import { AlertRoutingService } from './alert-routing.service';
import {
  APP_TRAFFIC_PREFIX,
  AppTraffic,
  OpenAppAlert,
  USUAL_LABEL,
  WatchedApplication,
  appFindings,
  closing,
  isAbout,
  judged,
  kindOfFingerprint,
  lastsLong,
} from './app-traffic-watch.core';
import {
  ApplicationTrafficService,
  routed,
  timed,
} from './application-traffic.service';
import { PrometheusQueryService } from './prometheus-query.service';
import {
  TrafficWatchConfig,
  trafficWatchConfigFrom,
} from './traffic-watch.config';

const BY = 'sum by (cluster_id, service)';
const USUAL_KEPT_MS = 10 * 60_000;
/** With hardly a visitor for this long, nobody can tell whether it is over. */
const TOO_QUIET_MS = 3600_000;

/** Others are being changed or are down on purpose, and the router answers with errors for them. */
const GOING = new Set([
  ApplicationStatus.RUNNING,
  ApplicationStatus.DEGRADED,
  ApplicationStatus.FAILED,
]);
const PUT_AWAY = new Set([
  ApplicationStatus.STOPPED,
  ApplicationStatus.DELETING,
  ApplicationStatus.DELETED,
]);

/** Figures by `cluster|route`, the way the router names each application's routes. */
type ByRoute = Map<string, number>;

interface Usual {
  rps: ByRoute;
  yesterday: ByRoute;
  p95: ByRoute;
  readAt: number;
}

/**
 * Looks at every application's traffic every two minutes, against its own last
 * hours, and tells its owner. The rules of vmalert wait ten minutes and know
 * no usual; they stay, for what is wrong only a little and for long.
 */
@Injectable()
export class AppTrafficWatchService {
  private readonly logger = new Logger(AppTrafficWatchService.name);
  private readonly config: TrafficWatchConfig;
  private looking = false;
  private usual: Usual | null = null;
  /** Open, and in order the last time: twice in a row and it is over. */
  private calm = new Set<string>();

  constructor(
    config: ConfigService,
    private readonly prometheus: PrometheusQueryService,
    private readonly traffic: ApplicationTrafficService,
    private readonly alerts: AlertEventsService,
    private readonly routing: AlertRoutingService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
  ) {
    this.config = trafficWatchConfigFrom((key) => config.get<string>(key));
  }

  @Cron(process.env.FLUI_APP_TRAFFIC_WATCH_CRON || '40 */2 * * * *')
  async tick(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      await this.look();
    } catch (error) {
      // Nothing is closed on a reading that failed: no figures is not good news.
      this.logger.warn(
        `Could not read the applications' traffic: ${(error as Error)?.message ?? String(error)}`,
      );
    } finally {
      this.looking = false;
    }
  }

  private async look(): Promise<void> {
    const apps = await this.applications.find({
      select: {
        id: true,
        slug: true,
        clusterId: true,
        k8sNamespace: true,
        port: true,
        portProtocol: true,
        userId: true,
        status: true,
      },
      where: { userId: Not(IsNull()), deletedAt: IsNull() },
    });
    const byId = new Map(apps.map((app) => [app.id, app]));
    const open = await this.alerts.openAlerts(APP_TRAFFIC_PREFIX);
    const read = await this.read();
    const seen = new Map(
      apps
        .filter(
          (app) => GOING.has(app.status) && read.steady.has(app.clusterId),
        )
        .map((app) => [app.id, this.watched(app, read)]),
    );
    const now = new Date();
    const openOf = (fingerprint: string): OpenAppAlert | undefined => {
      const row = open.get(fingerprint);
      if (!row) return undefined;
      const usual = Number.parseFloat(row.labels?.[USUAL_LABEL] ?? '');
      return {
        startsAt: row.startsAt,
        usual: Number.isFinite(usual) ? usual : null,
      };
    };
    const found = [...seen.values()].flatMap((app) =>
      appFindings(app, this.config, openOf, now),
    );
    const still = new Set(found.map((f) => f.fingerprint));
    const over = [...open]
      .filter(([fingerprint]) => !still.has(fingerprint))
      .flatMap(([fingerprint, row]) => {
        const why = this.over(fingerprint, row, byId, seen, now);
        return why === null
          ? []
          : [{ fingerprint, startsAt: row.startsAt, why }];
      });
    this.calm = new Set(
      [...open.keys()].filter((f) => !still.has(f) && this.calm.has(f)),
    );
    const incoming: IncomingAlert[] = [
      ...found.map((f) => ({
        ...f,
        status: 'firing' as const,
        startsAt: open.get(f.fingerprint)?.startsAt ?? now,
        endsAt: null,
      })),
      ...over.map(({ fingerprint, startsAt, why }) => ({
        ...closing(fingerprint, why || undefined),
        fingerprint,
        status: 'resolved' as const,
        startsAt,
        endsAt: now,
        labels: {},
      })),
    ];
    if (incoming.length === 0) return;
    for (const { kind, event } of await this.alerts.record(incoming)) {
      const ownerUserId = byId.get(event.applicationId ?? '')?.userId;
      // Without its owner it is nobody's news, least of all the administrators'.
      if (ownerUserId) await this.routing.deliver(kind, event, { ownerUserId });
    }
  }

  /** Why an open one is over: '' for the usual reason, null when nothing says that it is. */
  private over(
    fingerprint: string,
    row: OpenAlert,
    byId: Map<string, ApplicationEntity>,
    seen: Map<string, WatchedApplication>,
    now: Date,
  ): string | null {
    const id = [...byId.keys()].find((app) => isAbout(fingerprint, app));
    const app = id ? byId.get(id) : undefined;
    if (!app) return 'The application is gone';
    if (PUT_AWAY.has(app.status)) return 'The application was stopped';
    const traffic = seen.get(app.id)?.traffic;
    if (!traffic) return null;
    if (!judged(kindOfFingerprint(fingerprint), traffic)) {
      const quiet = now.getTime() - row.lastSeenAt.getTime() > TOO_QUIET_MS;
      return quiet ? 'Too few requests to tell any more' : null;
    }
    if (!this.calm.has(fingerprint)) {
      this.calm.add(fingerprint);
      return null;
    }
    return lastsLong(row.startsAt, now) ? 'It has become the usual' : '';
  }

  private watched(
    app: ApplicationEntity,
    read: Awaited<ReturnType<AppTrafficWatchService['read']>>,
  ): WatchedApplication {
    const pattern = this.traffic.traefikServicePattern({
      slug: app.slug,
      namespace: app.k8sNamespace,
      port: app.port,
      portProtocol: app.portProtocol,
    });
    const mine = pattern
      ? new RegExp(`^${app.clusterId}\\|(?:${pattern})$`)
      : null;
    const routes = [...read.requests.keys()].filter((key) => mine?.test(key));
    const of = (figures: ByRoute) =>
      routes.flatMap((key) => figures.get(key) ?? []);
    const traffic: AppTraffic = {
      requests: sum(of(read.requests)) ?? 0,
      serverErrors: sum(of(read.serverErrors)) ?? 0,
      rps: sum(of(read.rps)) ?? 0,
      p95: slowest(of(read.p95)),
      usualRps: slowest(
        [read.usual.rps, read.usual.yesterday].flatMap(
          (figures) => sum(of(figures)) ?? [],
        ),
      ),
      usualP95: slowest(of(read.usual.p95)),
    };
    return {
      id: app.id,
      slug: app.slug,
      clusterId: app.clusterId,
      namespace: app.k8sNamespace,
      traffic,
    };
  }

  private async read() {
    const [requests, serverErrors, rps, p95, steady, usual] = await Promise.all(
      [
        this.byRoute(routed((r) => `${BY} (increase_pure(${r}[5m]))`)),
        this.byRoute(
          routed((r) => `${BY} (increase_pure(${r}{code=~"5.."}[5m]))`),
        ),
        this.byRoute(routed((r) => `${BY} (rate(${r}[5m]))`)),
        this.byRoute(routed((_, duration) => p95Of(duration))),
        this.steadyClusters(),
        this.usually(),
      ],
    );
    return { requests, serverErrors, rps, p95, steady, usual };
  }

  /**
   * Clusters whose figures arrive now and did before: with a gap, all a counter
   * ever counted would read as the last five minutes, and silence as calm.
   */
  private async steadyClusters(): Promise<Set<string>> {
    const [now, before] = await Promise.all(
      ['', ' offset 5m'].map(async (when) => {
        const { data } = await this.prometheus.queryInstant(
          routed(
            (r) => `count by (cluster_id) (count_over_time(${r}[2m]${when}))`,
          ),
        );
        return new Set(
          (data?.result ?? []).map(({ metric }) => metric?.cluster_id ?? ''),
        );
      }),
    );
    return new Set([...now].filter((cluster) => before.has(cluster)));
  }

  private async usually(): Promise<Usual> {
    if (this.usual && Date.now() - this.usual.readAt < USUAL_KEPT_MS) {
      return this.usual;
    }
    const over = (query: string, window: string, before: string) =>
      `avg_over_time((${query})[${window}:10m] offset ${before})`;
    const rate = (window: string, before: string) =>
      this.byRoute(
        routed((r) => over(`${BY} (rate(${r}[5m]))`, window, before)),
      );
    const [rps, yesterday, p95] = await Promise.all([
      rate('6h', '15m'),
      // What comes every day at this time is no news.
      rate('1h', '23h30m'),
      this.byRoute(routed((_, duration) => over(p95Of(duration), '6h', '15m'))),
    ]);
    this.usual = { rps, yesterday, p95, readAt: Date.now() };
    return this.usual;
  }

  private async byRoute(query: string): Promise<ByRoute> {
    const response = await this.prometheus.queryInstant(query);
    const values: ByRoute = new Map();
    for (const { metric, value } of response.data?.result ?? []) {
      const figure = Number(value?.[1]);
      if (!Number.isFinite(figure) || !metric?.service) continue;
      values.set(`${metric.cluster_id ?? ''}|${metric.service}`, figure);
    }
    return values;
  }
}

const p95Of = (duration: string) =>
  `histogram_quantile(0.95, sum by (cluster_id, service, le) (rate(${duration}_bucket${timed('')}[5m])))`;

const sum = (figures: number[]): number | null =>
  figures.length ? figures.reduce((a, b) => a + b, 0) : null;

const slowest = (figures: number[]): number | null =>
  figures.length ? Math.max(...figures) : null;
