import {
  matchInventory,
  VULNERABILITY_FEED_FORMAT,
  VulnerabilityFeed,
} from './vulnerabilities.core';
import { InventoryItem } from './inventory.core';

const D1 = `sha256:${'a'.repeat(64)}`;
const D2 = `sha256:${'b'.repeat(64)}`;

const item = (over: Partial<InventoryItem>): InventoryItem => ({
  group: 'platform',
  namespace: 'flui-system',
  component: 'redis',
  container: 'redis',
  image: 'redis:7.4',
  digest: D1,
  pods: 1,
  nodes: ['n1'],
  ...over,
});

describe('matching what runs against the published findings', () => {
  const feed: VulnerabilityFeed = {
    format: VULNERABILITY_FEED_FORMAT,
    generatedAt: '2026-12-02T03:00:00Z',
    images: {
      [D1]: {
        image: 'redis:7.4',
        findings: [
          {
            id: 'CVE-2026-0002',
            severity: 'high' as const,
            package: 'libc',
            installed: '2.36',
            fixedIn: '2.36-9',
            kev: false,
          },
          {
            id: 'CVE-2026-0001',
            severity: 'medium' as const,
            package: 'openssl',
            installed: '3.0.1',
            fixedIn: null,
            kev: true,
          },
        ],
      },
    },
  };

  it('puts exploited findings first, then by severity, and counts them', () => {
    const report = matchInventory([item({})], feed);
    expect(report.images[0].findings.map((f) => f.id)).toEqual([
      'CVE-2026-0001',
      'CVE-2026-0002',
    ]);
    expect(report.summary).toMatchObject({
      high: 1,
      medium: 1,
      kev: 1,
      notAssessed: 0,
    });
    expect(report.feedGeneratedAt).toBe('2026-12-02T03:00:00Z');
  });

  it('says a build the feed has not seen is not assessed, never clean', () => {
    const report = matchInventory(
      [item({ digest: D2, group: 'customer' }), item({ digest: null })],
      feed,
    );
    expect(report.images.every((i) => !i.assessed)).toBe(true);
    expect(report.summary.notAssessed).toBe(2);
  });

  it('assesses nothing without a feed', () => {
    expect(matchInventory([item({})], null).summary.notAssessed).toBe(1);
  });

  it('never counts a finding Flui judged not affected, and lists it last', () => {
    const judged: VulnerabilityFeed = {
      ...feed,
      images: {
        [D1]: {
          image: 'redis:7.4',
          findings: [
            {
              id: 'CVE-2026-9',
              severity: 'critical',
              package: 'zlib',
              installed: '1.3',
              fixedIn: '1.4',
              kev: true,
              notAffected: {
                justification: 'vulnerable_code_not_present',
                statement: 'Fixed in the build this image ships.',
              },
            },
            {
              id: 'CVE-2026-1',
              severity: 'low',
              package: 'busybox',
              installed: '1.37',
              fixedIn: null,
              kev: false,
            },
          ],
        },
      },
    };
    const report = matchInventory([item({})], judged);
    expect(report.summary).toMatchObject({ critical: 0, low: 1, kev: 0 });
    expect(report.images[0].findings.map((f) => f.id)).toEqual([
      'CVE-2026-1',
      'CVE-2026-9',
    ]);
  });
});
