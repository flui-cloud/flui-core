jest.mock('@kubernetes/client-node', () => ({}));
import { FakeAlertEvents } from '../observability/testing/fake-alert-events';
import { ExposureBlock } from './exposure.core';
import { SecurityUpdateNoticeService } from './security-update-notice.service';

const clean: ExposureBlock = {
  state: 'ok',
  reason: '',
  findingsAt: '2026-12-12T03:23:00.000Z',
  exploited: 0,
  exploitedImages: 0,
  criticalWithFix: 0,
  update: null,
  notAssessed: 0,
  unreachableClusters: [],
  items: [],
};

const fixable = (version: string): ExposureBlock => ({
  ...clean,
  state: 'act',
  update: { version, fixes: 1 },
  items: [
    {
      component: 'traefik',
      group: 'system',
      image: 'rancher/mirrored-library-traefik',
      running: '3.6.13',
      clusters: ['control'],
      exploited: 1,
      critical: 0,
      criticalWithFix: 0,
      fix: 'platform-update',
      fixVersion: version,
      open: true,
    },
  ],
});

describe('SecurityUpdateNoticeService', () => {
  let reading: { exposure: ExposureBlock; read: boolean };
  let alerts: FakeAlertEvents;
  let delivered: Array<{ kind: string; summary: string }>;
  let service: SecurityUpdateNoticeService;

  const at = (iso: string) => service.check(new Date(iso));

  beforeEach(() => {
    reading = { exposure: clean, read: true };
    alerts = new FakeAlertEvents();
    delivered = [];
    service = new SecurityUpdateNoticeService(
      { releasedExposure: async () => reading } as never,
      alerts as never,
      {
        deliver: async (
          kind: string,
          event: { annotations: Record<string, string> },
        ) => {
          delivered.push({ kind, summary: event.annotations.summary });
        },
      } as never,
    );
  });

  it('stays quiet while no released version fixes anything', async () => {
    await at('2026-12-12T06:17:00Z');
    expect(alerts.episodes).toEqual([]);
    expect(delivered).toEqual([]);
  });

  it('tells once when a release fixes what runs, and once when it is applied', async () => {
    reading = { exposure: fixable('0.16.0-rc.22'), read: true };
    await at('2026-12-12T06:17:00Z');
    await at('2026-12-12T12:17:00Z');
    reading = { exposure: fixable('0.16.0-rc.23'), read: true };
    await at('2026-12-12T18:17:00Z');
    expect(delivered).toEqual([
      {
        kind: 'fired',
        summary:
          'Flui 0.16.0-rc.22 fixes vulnerabilities in 1 image that run here',
      },
    ]);
    expect(alerts.episodes[0].annotations?.summary).toContain('0.16.0-rc.23');

    reading = { exposure: clean, read: true };
    await at('2026-12-13T00:17:00Z');
    expect(delivered.map((d) => d.kind)).toEqual(['fired', 'resolved']);
  });

  it('keeps the notice open when the reading is incomplete', async () => {
    reading = { exposure: fixable('0.16.0-rc.22'), read: true };
    await at('2026-12-12T06:17:00Z');
    reading = { exposure: clean, read: false };
    await at('2026-12-12T12:17:00Z');
    reading = {
      exposure: { ...clean, unreachableClusters: ['edge'] },
      read: true,
    };
    await at('2026-12-12T18:17:00Z');
    expect(alerts.episodes[0].status).toBe('firing');
    expect(delivered.map((d) => d.kind)).toEqual(['fired']);
  });
});
