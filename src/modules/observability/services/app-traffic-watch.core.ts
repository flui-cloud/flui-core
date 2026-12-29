import { createHash } from 'node:crypto';
import type { IncomingAlert } from './alert-events.service';
import type { TrafficWatchConfig } from './traffic-watch.config';

export const APP_TRAFFIC_PREFIX = 'flui-app-traffic:';

/** One application's last five minutes, beside its own last hours. */
export interface AppTraffic {
  requests: number;
  serverErrors: number;
  rps: number;
  /** Seconds within which 95% of the requests were answered. */
  p95: number | null;
  /** Null for an application Flui has not watched long enough. */
  usualRps: number | null;
  usualP95: number | null;
}

export interface WatchedApplication {
  id: string;
  slug: string;
  clusterId: string;
  namespace: string | null;
  traffic: AppTraffic;
}

export type AppTrafficKind = 'errors' | 'slow' | 'peak';

const ALERTNAME: Record<AppTrafficKind, string> = {
  errors: 'FluiAppErrorsSudden',
  slow: 'FluiAppSlower',
  peak: 'FluiAppTrafficPeak',
};

const OVER: Record<AppTrafficKind, string> = {
  errors: 'Requests are answered again',
  slow: 'Answers are back to their usual speed',
  peak: 'Requests are back to their usual pace',
};

/** What an owner hears at once: it is happening to their visitors now. */
export const APP_TRAFFIC_ALERTS = new Set([
  ...Object.values(ALERTNAME),
  'FluiAppHighErrorRate',
  'FluiAppHighLatency',
]);

/**
 * How grave each is on a phone: a peak may be good news, errors never are, and
 * only the graver of two about one application rings again.
 */
export const APP_TRAFFIC_TOLD_AS: Record<string, string> = {
  [ALERTNAME.peak]: 'info',
  [ALERTNAME.errors]: 'critical',
};

/** Fewer than this in five minutes say more about luck than about the application. */
const FEWEST_ERRORS = 10;
const FEWEST_REQUESTS = 30;
const SLOWER_TIMES = 3;
/** What is open closes only well under the line it crossed, or it would come and go. */
const EASES_AT = 0.6;
/** What has lasted this long is the new usual. */
const NEW_USUAL_MS = 24 * 3600_000;

/** One that was told and is not over, and what was usual when it began. */
export interface OpenAppAlert {
  startsAt: Date;
  usual: number | null;
}

export function appFingerprint(
  kind: AppTrafficKind,
  applicationId: string,
): string {
  const id = createHash('sha256').update(applicationId).digest('hex');
  return `${APP_TRAFFIC_PREFIX}${kind}:${id.slice(0, 20)}`;
}

export const isAbout = (fingerprint: string, applicationId: string): boolean =>
  fingerprint === appFingerprint(kindOfFingerprint(fingerprint), applicationId);

export const kindOfFingerprint = (fingerprint: string): AppTrafficKind =>
  fingerprint.slice(APP_TRAFFIC_PREFIX.length).split(':')[0] as AppTrafficKind;

/** Whether so few requests can say that it is over. */
export function judged(kind: AppTrafficKind, t: AppTraffic): boolean {
  if (kind === 'errors') return t.requests >= FEWEST_ERRORS;
  if (kind === 'slow')
    return t.requests >= FEWEST_REQUESTS * EASES_AT && t.p95 !== null;
  return true;
}

export function closing(
  fingerprint: string,
  over?: string,
): Pick<IncomingAlert, 'alertname' | 'severity' | 'annotations'> {
  const kind = kindOfFingerprint(fingerprint);
  return {
    alertname: ALERTNAME[kind],
    severity: 'warning',
    annotations: { summary: over ?? OVER[kind] },
  };
}

const errorShare = (t: AppTraffic) =>
  t.requests > 0 ? (t.serverErrors / t.requests) * 100 : 0;

const CROSSED: Record<
  AppTrafficKind,
  (t: AppTraffic, config: TrafficWatchConfig, ease: number) => boolean
> = {
  errors: (t, { appErrorPercent }, ease) =>
    appErrorPercent > 0 &&
    t.serverErrors >= FEWEST_ERRORS * ease &&
    errorShare(t) >= appErrorPercent * ease,
  slow: (t, { appSlowSeconds }, ease) =>
    appSlowSeconds > 0 &&
    t.requests >= FEWEST_REQUESTS * ease &&
    t.p95 !== null &&
    t.usualP95 !== null &&
    t.p95 >= appSlowSeconds * ease &&
    t.p95 >= SLOWER_TIMES * t.usualP95 * ease,
  peak: (t, { spikeFactor, spikeMinRps }, ease) =>
    spikeFactor > 0 &&
    t.usualRps !== null &&
    t.rps >= spikeMinRps * ease &&
    t.rps >= spikeFactor * t.usualRps * ease,
};

const round = (n: number, digits = 0) => n.toFixed(digits);

function said(kind: AppTrafficKind, t: AppTraffic): Record<string, string> {
  if (kind === 'errors') {
    return {
      summary: `${round(errorShare(t))}% of requests are failing`,
      description: `${round(t.serverErrors)} of ${round(t.requests)} requests in five minutes got a server error.`,
    };
  }
  if (kind === 'slow') {
    return {
      summary: `Answers take up to ${round(t.p95 ?? 0, 1)} seconds`,
      description: `They usually take up to ${round(t.usualP95 ?? 0, 2)} seconds.`,
    };
  }
  const usual = t.usualRps ?? 0;
  return {
    summary: `${round(t.rps)} requests a second`,
    description:
      usual >= 0.1
        ? `${round(t.rps / usual)} times what it usually gets.`
        : 'It usually gets almost none.',
  };
}

export const USUAL_LABEL = 'usual';

const usualOf = (kind: AppTrafficKind, t: AppTraffic): number | null => {
  if (kind === 'errors') return null;
  return kind === 'slow' ? t.usualP95 : t.usualRps;
};

/** Hours of slowness become the average of the last hours: they must not pass for a recovery. */
function asWhenItBegan(
  kind: AppTrafficKind,
  t: AppTraffic,
  { startsAt, usual }: OpenAppAlert,
  now: Date,
): AppTraffic {
  if (usual === null || lastsLong(startsAt, now)) return t;
  if (kind === 'slow') return { ...t, usualP95: usual };
  return kind === 'peak' ? { ...t, usualRps: usual } : t;
}

export const lastsLong = (startsAt: Date, now: Date): boolean =>
  now.getTime() - startsAt.getTime() > NEW_USUAL_MS;

type Finding = Omit<IncomingAlert, 'status' | 'startsAt' | 'endsAt'>;

export function appFindings(
  app: WatchedApplication,
  config: TrafficWatchConfig,
  openOf: (fingerprint: string) => OpenAppAlert | undefined,
  now = new Date(),
): Finding[] {
  return (['errors', 'slow', 'peak'] as const).flatMap((kind) => {
    const fingerprint = appFingerprint(kind, app.id);
    const open = openOf(fingerprint);
    const traffic = open
      ? asWhenItBegan(kind, app.traffic, open, now)
      : app.traffic;
    if (!CROSSED[kind](traffic, config, open ? EASES_AT : 1)) return [];
    const usual = usualOf(kind, traffic);
    return [
      {
        fingerprint,
        alertname: ALERTNAME[kind],
        severity: 'warning',
        fluiKind: 'traffic',
        clusterId: app.clusterId,
        applicationId: app.id,
        applicationSlug: app.slug,
        namespace: app.namespace,
        labels: usual === null ? {} : { [USUAL_LABEL]: `${usual}` },
        annotations: said(kind, traffic),
      },
    ];
  });
}
