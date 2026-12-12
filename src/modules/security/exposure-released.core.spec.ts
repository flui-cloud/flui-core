import { releasedIn } from './exposure.core';
import { VulnerabilityFeed } from './vulnerabilities.core';

const D = (n: number) => `sha256:${String(n).repeat(64).slice(0, 64)}`;

const feed = (images: VulnerabilityFeed['images']): VulnerabilityFeed => ({
  format: 'flui.vulnerabilities/v1',
  generatedAt: '2026-12-03T18:37:54.840Z',
  images,
});

describe('releasedIn', () => {
  const release = {
    version: '0.16.0-rc.22',
    images: [
      'ghcr.io/flui-cloud/core:0.16.0-rc.22',
      'ghcr.io/flui-cloud/flui-authz:0.8.1',
      `grafana/grafana:13.3.2@${D(2)}`,
    ],
  };
  const pulled = (...refs: string[]) =>
    feed(
      Object.fromEntries(
        refs.map((ref, i) => [
          D(i + 3),
          { image: `${ref}@${D(i + 3)}`, findings: [] },
        ]),
      ),
    );

  it('counts a release once the findings carry every image Flui built for it', () => {
    expect(
      releasedIn(
        release,
        pulled(
          'ghcr.io/flui-cloud/core:0.16.0-rc.22',
          'ghcr.io/flui-cloud/flui-authz:0.8.1',
        ),
      ),
    ).toBe(true);
  });

  it('does not count a release announced in the index before its images are out', () => {
    expect(
      releasedIn(
        release,
        pulled(
          'ghcr.io/flui-cloud/core:0.16.0-rc.21',
          'ghcr.io/flui-cloud/flui-authz:0.8.1',
        ),
      ),
    ).toBe(false);
    expect(releasedIn(release, null)).toBe(false);
  });

  it('needs at least one image of Flui’s own to tell', () => {
    expect(
      releasedIn(
        { version: '0.16.0', images: [`grafana/grafana:13.3.2@${D(2)}`] },
        pulled('grafana/grafana:13.3.2'),
      ),
    ).toBe(false);
  });
});
