/** The requests the example applications receive. */
import {
  SingleAppTrafficHistoryResponseDto,
  SingleAppTrafficResponseDto,
} from '../../observability/dto/application-traffic.dto';
import { requireExampleApp } from './sandbox-world-apps';
import { CLUSTER_ID, mark, SandboxStandInQuery } from './sandbox-world-core';
import { namespaceOf, PRODUCTION_APPS } from './sandbox-world-pulse';
import { drift, iso, named, range, round1 } from './sandbox-world-telemetry';
import { WORLD_LINKS, WorldApp } from './sandbox-world-topology-data';

type Params = Record<string, string | undefined>;

const routeOf = (app: WorldApp) =>
  WORLD_LINKS.find((link) => link.from === null && link.to === app.id);

function trafficAt(app: WorldApp, at: number) {
  const route = routeOf(app);
  if (!route?.rps) return null;
  const rps = round1(route.rps * (1 + 0.18 * drift(at, 120_000, app.ramMb)));
  const failing = (rps * (route.errorPct ?? 0)) / 100;
  return { rps, failing, notFound: rps * 0.011, p95: 0.18 };
}

export function exampleApplicationTraffic(
  now: number,
  _query?: SandboxStandInQuery,
  params?: Params,
): SingleAppTrafficResponseDto {
  const app = requireExampleApp(params);
  const seen = trafficAt(app, now);
  const rate = (value: number) => (seen ? Number(value.toFixed(3)) : null);
  return mark({
    ...named(app),
    traefik_service: null,
    is_routable: seen !== null,
    window: '5m',
    traffic: {
      rate: {
        requests_per_second: seen?.rps ?? null,
        requests_in_window: seen ? Math.round(seen.rps * 300) : null,
      },
      status: {
        rate_2xx: rate((seen?.rps ?? 0) * 0.965),
        rate_3xx: rate((seen?.rps ?? 0) * 0.02),
        rate_4xx: rate(seen?.notFound ?? 0),
        rate_5xx: rate(seen?.failing ?? 0),
        server_error_percent: seen ? (routeOf(app)?.errorPct ?? 0) : null,
        client_error_percent: seen ? 1.1 : null,
      },
      latency: {
        p50_seconds: seen ? 0.04 : null,
        p90_seconds: seen ? 0.12 : null,
        p95_seconds: seen?.p95 ?? null,
        p99_seconds: seen ? 0.41 : null,
        mean_seconds: seen ? 0.06 : null,
        estimates_are_coarse: true,
        bucket_boundaries_seconds: [0.1, 0.3, 1.2, 5],
      },
      by_method: seen
        ? [
            { method: 'GET', requests_per_second: rate(seen.rps * 0.92) },
            { method: 'POST', requests_per_second: rate(seen.rps * 0.08) },
          ]
        : [],
      by_status_code: seen
        ? [
            { code: '200', requests_per_second: rate(seen.rps * 0.965) },
            { code: '404', requests_per_second: rate(seen.notFound) },
          ]
        : [],
    },
    queried_at: iso(now),
  }) as unknown as SingleAppTrafficResponseDto;
}

export function exampleApplicationTrafficHistory(
  now: number,
  query?: SandboxStandInQuery,
  params?: Params,
): SingleAppTrafficHistoryResponseDto {
  const app = requireExampleApp(params);
  const { points, said } = range(now, query);
  return mark({
    ...named(app),
    traefik_service: null,
    is_routable: routeOf(app) !== undefined,
    window: '5m',
    ...said,
    data_points: points.map((at) => {
      const seen = trafficAt(app, at);
      return {
        timestamp: iso(at),
        requests_per_second: seen?.rps ?? null,
        rate_4xx: seen ? Number(seen.notFound.toFixed(3)) : null,
        rate_5xx: seen ? Number(seen.failing.toFixed(3)) : null,
        p95_seconds: seen?.p95 ?? null,
      };
    }),
  });
}

export function exampleClusterTraffic(now: number) {
  return mark({
    cluster_id: CLUSTER_ID,
    window: '5m',
    applications: PRODUCTION_APPS.map((app) => {
      const seen = trafficAt(app, now);
      return {
        app_id: app.id,
        app_name: app.name,
        namespace: namespaceOf(app),
        traefik_service: null,
        is_routable: seen !== null,
        requests_per_second: seen?.rps ?? null,
        server_error_percent: seen ? (routeOf(app)?.errorPct ?? 0) : null,
        p95_seconds: seen?.p95 ?? null,
      };
    }),
    queried_at: iso(now),
  });
}
