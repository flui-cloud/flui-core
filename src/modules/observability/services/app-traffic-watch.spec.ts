jest.mock('@kubernetes/client-node', () => ({}));

import { ApplicationTrafficService } from './application-traffic.service';
import {
  AppTraffic,
  OpenAppAlert,
  WatchedApplication,
  appFindings,
  appFingerprint,
} from './app-traffic-watch.core';
import type { OpenAlert } from './alert-events.service';
import { AppTrafficWatchService } from './app-traffic-watch.service';
import { trafficWatchConfigFrom } from './traffic-watch.config';

const config = trafficWatchConfigFrom(() => undefined);
const quiet: AppTraffic = {
  requests: 600,
  serverErrors: 1,
  rps: 2,
  p95: 0.2,
  usualRps: 2,
  usualP95: 0.2,
};
const shop = (traffic: Partial<AppTraffic>): WatchedApplication => ({
  id: 'app-1',
  slug: 'shop',
  clusterId: 'c1',
  namespace: 'user-ada',
  traffic: { ...quiet, ...traffic },
});
const noon = new Date('2026-12-29T12:00:00Z');
const names = (
  traffic: Partial<AppTraffic>,
  open: string[] = [],
  since: Partial<OpenAppAlert> = {},
) =>
  appFindings(
    shop(traffic),
    config,
    (f) =>
      open.includes(f) ? { startsAt: noon, usual: null, ...since } : undefined,
    noon,
  ).map((f) => f.alertname);

describe("one application's traffic", () => {
  it('says nothing on an ordinary day', () => {
    expect(names({})).toEqual([]);
  });

  it('says how much is failing, in words that need no page', () => {
    const [found] = appFindings(
      shop({ serverErrors: 90 }),
      config,
      () => undefined,
    );
    expect(found).toMatchObject({
      alertname: 'FluiAppErrorsSudden',
      applicationId: 'app-1',
      applicationSlug: 'shop',
      annotations: {
        summary: '15% of requests are failing',
        description: '90 of 600 requests in five minutes got a server error.',
      },
    });
  });

  it('does not judge an application by a handful of requests', () => {
    expect(names({ requests: 12, serverErrors: 9 })).toEqual([]);
    expect(names({ requests: 20, p95: 8 })).toEqual([]);
    expect(names({ rps: 4, usualRps: 0.1 })).toEqual([]);
  });

  it('calls it slow only against what it usually takes', () => {
    expect(names({ p95: 3 })).toEqual(['FluiAppSlower']);
    expect(names({ p95: 3, usualP95: 2.5 })).toEqual([]);
    expect(names({ p95: 0.9, usualP95: 0.05 })).toEqual([]);
    expect(names({ p95: 9, usualP95: null })).toEqual([]);
  });

  it('notices a peak, also on what was idle, not on what is new', () => {
    expect(names({ rps: 9 })).toEqual(['FluiAppTrafficPeak']);
    expect(names({ rps: 9, usualRps: 0 })).toEqual(['FluiAppTrafficPeak']);
    expect(names({ rps: 90, usualRps: null })).toEqual([]);
  });

  it('keeps what is open until it is well over', () => {
    const open = [appFingerprint('errors', 'app-1')];
    expect(names({ serverErrors: 45 })).toEqual([]);
    expect(names({ serverErrors: 45 }, open)).toEqual(['FluiAppErrorsSudden']);
    expect(names({ serverErrors: 10 }, open)).toEqual([]);
  });

  it('does not take hours of slowness for the usual speed', () => {
    const open = [appFingerprint('slow', 'app-1')];
    const now = { p95: 3, usualP95: 2.8 };
    expect(names(now, open, { usual: 0.2 })).toEqual(['FluiAppSlower']);
    const longAgo = new Date(noon.getTime() - 25 * 3600_000);
    expect(names(now, open, { usual: 0.2, startsAt: longAgo })).toEqual([]);
  });

  it('can be turned off, one by one', () => {
    const off = trafficWatchConfigFrom((key) =>
      key === 'FLUI_ALERT_APP_ERROR_PERCENT' ? '0' : undefined,
    );
    expect(
      appFindings(shop({ serverErrors: 300 }), off, () => undefined),
    ).toEqual([]);
  });
});

describe('AppTrafficWatchService', () => {
  const app = {
    id: 'app-1',
    slug: 'shop',
    clusterId: 'c1',
    k8sNamespace: 'user-ada',
    port: 80,
    portProtocol: 'http',
    userId: 'ada',
    status: 'running',
  };
  let apps: Array<Record<string, unknown>> = [app];
  const route = 'user-ada-shop-svc-80@kubernetes';
  const figures = {
    requests: 600,
    errors: 120,
    rps: 2,
    p95: 0.2,
  };
  let failing = false;
  let steady = true;
  let labels = { cluster_id: 'c1', service: route };
  const prometheus = {
    queryInstant: jest.fn(async (query: string) => {
      if (failing) throw new Error('no answer');
      if (query.includes('count_over_time')) {
        const there = steady || !query.includes('offset');
        return {
          data: { result: there ? [{ metric: labels, value: [0, '9'] }] : [] },
        };
      }
      const kind = query.includes('histogram')
        ? 'p95'
        : query.includes('5..')
          ? 'errors'
          : query.includes('increase_pure')
            ? 'requests'
            : 'rps';
      return {
        data: { result: [{ metric: labels, value: [0, `${figures[kind]}`] }] },
      };
    }),
  };
  const open = new Map<string, OpenAlert>();
  const errors = appFingerprint('errors', 'app-1');
  const began = (minutesAgo = 5): OpenAlert => {
    const at = new Date(Date.now() - minutesAgo * 60_000);
    return { startsAt: at, lastSeenAt: at, labels: {} };
  };
  const alerts = {
    openAlerts: jest.fn(async () => open),
    record: jest.fn(async (incoming: Array<{ status: string }>) =>
      incoming.map((a) => ({
        kind: a.status === 'firing' ? 'fired' : 'resolved',
        event: { applicationId: 'app-1', ...a },
      })),
    ),
  };
  const routing = { deliver: jest.fn().mockResolvedValue(undefined) };
  const service = () =>
    new AppTrafficWatchService(
      { get: () => undefined } as never,
      prometheus as never,
      new ApplicationTrafficService(prometheus as never),
      alerts as never,
      routing as never,
      { find: async () => apps } as never,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    open.clear();
    failing = false;
    labels = { cluster_id: 'c1', service: route };
    figures.errors = 120;
    figures.requests = 600;
    steady = true;
    apps = [app];
  });

  it('tells the owner of the application', async () => {
    await service().tick();
    expect(routing.deliver).toHaveBeenCalledTimes(1);
    expect(routing.deliver).toHaveBeenCalledWith(
      'fired',
      expect.objectContaining({ alertname: 'FluiAppErrorsSudden' }),
      { ownerUserId: 'ada' },
    );
  });

  it('never takes the same name on another cluster for this one', async () => {
    labels = { cluster_id: 'c2', service: route };
    await service().tick();
    expect(alerts.record).not.toHaveBeenCalled();
  });

  const closed = (summary: string) => [
    expect.objectContaining({
      fingerprint: errors,
      status: 'resolved',
      alertname: 'FluiAppErrorsSudden',
      annotations: { summary },
    }),
  ];

  it('closes what is over when it reads so twice in a row', async () => {
    open.set(errors, began());
    figures.errors = 0;
    const watch = service();
    await watch.tick();
    expect(alerts.record).not.toHaveBeenCalled();
    await watch.tick();
    expect(alerts.record).toHaveBeenCalledWith(
      closed('Requests are answered again'),
    );
  });

  it('closes nothing without figures, after a gap in them, or with hardly a visitor', async () => {
    open.set(errors, began());
    figures.errors = 0;
    const watch = service();
    failing = true;
    await watch.tick();
    failing = false;
    steady = false;
    await watch.tick();
    steady = true;
    figures.requests = 4;
    await watch.tick();
    await watch.tick();
    expect(alerts.record).not.toHaveBeenCalled();
    open.set(errors, began(90));
    await watch.tick();
    expect(alerts.record).toHaveBeenCalledWith(
      closed('Too few requests to tell any more'),
    );
  });

  it('does not take what a counter ever counted for the last minutes', async () => {
    steady = false;
    await service().tick();
    expect(alerts.record).not.toHaveBeenCalled();
  });

  it('is silent about an application stopped or being changed', async () => {
    for (const status of ['stopped', 'updating', 'deleting']) {
      apps = [{ ...app, status }];
      await service().tick();
    }
    expect(alerts.record).not.toHaveBeenCalled();
    apps = [{ ...app, status: 'stopped' }];
    open.set(errors, began());
    await service().tick();
    expect(alerts.record).toHaveBeenCalledWith(
      closed('The application was stopped'),
    );
  });

  it('tells nobody about an application that is gone', async () => {
    apps = [];
    open.set(errors, began());
    await service().tick();
    expect(alerts.record).toHaveBeenCalledWith(
      closed('The application is gone'),
    );
    expect(routing.deliver).not.toHaveBeenCalled();
  });
});
