import { spaceVulnerabilities } from './sandbox-space-vulnerabilities';

const finding = (
  severity: 'critical' | 'high' | 'medium' | 'low',
  extra: Record<string, unknown> = {},
) => ({
  id: `CVE-${severity}`,
  severity,
  package: 'openssl',
  installed: '1.0',
  fixedIn: null,
  kev: false,
  ...extra,
});

describe('spaceVulnerabilities', () => {
  it('counts the guest’s own images only, and says which were never assessed', () => {
    const out = spaceVulnerabilities(
      {
        feedGeneratedAt: '2026-12-12T06:00:00Z',
        images: [
          {
            group: 'catalog',
            namespace: 'p-area-1',
            component: 'uptime',
            container: 'app',
            image: 'louislam/uptime-kuma:1.23.11',
            digest: 'sha256:a',
            assessed: true,
            findings: [
              finding('high', { fixedIn: '1.23.16' }),
              finding('high', { kev: true }),
              finding('medium', {
                notAffected: { justification: 'x', statement: 'y' },
              }),
            ],
          },
          {
            group: 'customer',
            namespace: 'p-area-1',
            component: 'notes',
            container: 'app',
            image: 'registry/apps/notes:9f3c',
            digest: 'sha256:b',
            assessed: false,
            findings: [],
          },
          {
            group: 'customer',
            namespace: 'p-area-2',
            component: 'someone-else',
            container: 'app',
            image: 'registry/apps/other:1',
            digest: 'sha256:c',
            assessed: true,
            findings: [finding('critical')],
          },
        ],
      } as never,
      'p-area-1',
    );
    expect(out.images.map((i) => i.component)).toEqual(['uptime', 'notes']);
    expect(out.images[0].counts).toEqual({
      critical: 0,
      high: 2,
      medium: 0,
      low: 0,
      kev: 1,
      fixable: 1,
    });
    expect(out.summary).toEqual({
      critical: 0,
      high: 2,
      medium: 0,
      low: 0,
      kev: 1,
      notAssessed: 1,
    });
    expect(JSON.stringify(out)).not.toContain('someone-else');
  });
});
