import { ExposureBlock, ExposureItem } from './exposure.core';
import {
  SECURITY_UPDATE_ALERT,
  SECURITY_UPDATE_FINGERPRINT,
  securityUpdateAlert,
  securityUpdateStatus,
} from './security-update-notice.core';

const item = (over: Partial<ExposureItem> = {}): ExposureItem => ({
  component: 'traefik',
  group: 'system',
  image: 'rancher/mirrored-library-traefik',
  running: '3.6.13',
  clusters: ['control'],
  exploited: 1,
  critical: 2,
  criticalWithFix: 2,
  fix: 'platform-update',
  fixVersion: '0.16.0-rc.22',
  open: true,
  ...over,
});

const block = (over: Partial<ExposureBlock> = {}): ExposureBlock => ({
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
  ...over,
});

const NOW = new Date('2026-12-12T12:17:00Z');

describe('securityUpdateStatus', () => {
  it('fires while a released Flui version fixes something that runs', () => {
    const exposure = block({
      update: { version: '0.16.0-rc.22', fixes: 1 },
      items: [item()],
    });
    expect(securityUpdateStatus(exposure, true)).toBe('firing');
  });

  it('resolves on a complete reading with nothing left for a release to fix', () => {
    expect(securityUpdateStatus(block(), true)).toBe('resolved');
  });

  it('says nothing when a part could not be read', () => {
    expect(securityUpdateStatus(block(), false)).toBeNull();
    expect(
      securityUpdateStatus(block({ unreachableClusters: ['edge'] }), true),
    ).toBeNull();
  });
});

describe('securityUpdateAlert', () => {
  it('names the release, what it replaces and how to update', () => {
    const exposure = block({
      update: { version: '0.16.0-rc.22', fixes: 2 },
      items: [
        item(),
        item({
          component: 'local-path-provisioner',
          running: 'v0.0.37',
          exploited: 0,
          critical: 1,
        }),
        item({ component: 'grafana', fix: 'upstream', fixVersion: null }),
      ],
    });
    const alert = securityUpdateAlert(exposure, 'firing', NOW, NOW);
    expect(alert).toMatchObject({
      fingerprint: SECURITY_UPDATE_FINGERPRINT,
      alertname: SECURITY_UPDATE_ALERT,
      status: 'firing',
      severity: 'critical',
      fluiKind: 'security',
      endsAt: null,
      labels: { release: '0.16.0-rc.22' },
    });
    expect(alert.annotations.summary).toBe(
      'Flui 0.16.0-rc.22 fixes vulnerabilities in 2 images that run here',
    );
    expect(alert.annotations.description).toContain(
      'traefik 3.6.13 (1 exploited and 2 critical); local-path-provisioner v0.0.37 (1 critical)',
    );
    expect(alert.annotations.description).not.toContain('grafana');
    expect(alert.annotations.description).toContain('flui env upgrade');
  });

  it('names five images and counts the rest', () => {
    const items = Array.from({ length: 7 }, (_, i) =>
      item({ component: `c${i}` }),
    );
    const alert = securityUpdateAlert(
      block({ update: { version: '0.16.0', fixes: 7 }, items }),
      'firing',
      NOW,
      NOW,
    );
    expect(alert.annotations.description).toContain('c4 3.6.13');
    expect(alert.annotations.description).not.toContain('c5 ');
    expect(alert.annotations.description).toContain('; 2 more.');
  });

  it('closes the episode it was given', () => {
    const since = new Date('2026-12-10T06:17:00Z');
    const alert = securityUpdateAlert(block(), 'resolved', since, NOW);
    expect(alert).toMatchObject({
      status: 'resolved',
      startsAt: since,
      endsAt: NOW,
    });
    expect(alert.labels).toEqual({ alertname: SECURITY_UPDATE_ALERT });
  });
});
