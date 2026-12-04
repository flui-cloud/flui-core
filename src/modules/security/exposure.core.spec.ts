import { buildExposure, repositoryOf } from './exposure.core';
import {
  Finding,
  ImageFindings,
  VulnerabilityFeed,
} from './vulnerabilities.core';

const D = (n: number) => `sha256:${String(n).repeat(64).slice(0, 64)}`;

const crit = (id: string, fixedIn: string | null, kev = false): Finding => ({
  id,
  severity: 'critical',
  package: 'pkg',
  installed: '1',
  fixedIn,
  kev,
});

const image = (
  over: Partial<ImageFindings> & Pick<ImageFindings, 'image' | 'findings'>,
): ImageFindings => ({
  group: 'platform',
  namespace: 'flui-system',
  component: 'thing',
  container: 'main',
  digest: D(1),
  assessed: true,
  ...over,
});

const feed = (images: VulnerabilityFeed['images']): VulnerabilityFeed => ({
  format: 'flui.vulnerabilities/v1',
  generatedAt: '2026-12-03T18:37:54.840Z',
  images,
});

describe('repositoryOf', () => {
  it('drops the tag, the digest and Docker Hub’s implicit names', () => {
    expect(repositoryOf(`docker.io/library/redis:7@${D(1)}`)).toBe('redis');
    expect(repositoryOf('grafana/grafana:13.3.2')).toBe('grafana/grafana');
    expect(repositoryOf('ghcr.io/flui-cloud/core:0.16.0')).toBe(
      'ghcr.io/flui-cloud/core',
    );
    expect(repositoryOf('localhost:5000/app')).toBe('localhost:5000/app');
  });
});

describe('buildExposure', () => {
  it('says act when the available release ships a fixed image', () => {
    const running = image({
      component: 'grafana',
      image: 'grafana/grafana:13.0.1',
      digest: D(1),
      findings: [crit('CVE-1', '13.3.2', true), crit('CVE-2', '13.3.2')],
    });
    const block = buildExposure(
      [{ clusterName: 'control', images: [running] }],
      feed({
        [D(1)]: {
          image: `grafana/grafana:13.0.1@${D(1)}`,
          findings: running.findings,
        },
        [D(2)]: { image: `grafana/grafana:13.3.2@${D(2)}`, findings: [] },
      }),
      { version: '0.16.0', images: [`grafana/grafana:13.3.2@${D(2)}`] },
    );
    expect(block.state).toBe('act');
    expect(block.update).toEqual({ version: '0.16.0', fixes: 1 });
    expect(block.items[0]).toMatchObject({
      fix: 'platform-update',
      fixVersion: '0.16.0',
      open: true,
      exploited: 1,
      critical: 2,
    });
  });

  it('keeps a Flui-built image open while a fix exists and no release ships it', () => {
    const block = buildExposure(
      [
        {
          clusterName: 'control',
          images: [
            image({
              image: `ghcr.io/flui-cloud/kopia:0.23.1@${D(3)}`,
              digest: D(3),
              findings: [crit('GO-1', '1.26.9')],
            }),
          ],
        },
      ],
      feed({}),
      null,
    );
    expect(block.items[0]).toMatchObject({ fix: 'flui', open: true });
    expect(block.state).toBe('attention');
  });

  it('counts a third-party image with no fixed build as waiting upstream, not open', () => {
    const block = buildExposure(
      [
        {
          clusterName: 'control',
          images: [
            image({
              image: 'quay.io/x/y:1',
              findings: [crit('CVE-3', '2'), crit('CVE-4', null)],
            }),
          ],
        },
      ],
      feed({}),
      null,
    );
    expect(block.items[0]).toMatchObject({ fix: 'upstream', open: false });
    expect(block.state).toBe('ok');
  });

  it('keeps an exploited vulnerability in sight while it waits upstream', () => {
    const block = buildExposure(
      [
        {
          clusterName: 'control',
          images: [
            image({
              image: 'quay.io/x/y:1',
              findings: [crit('CVE-5', null, true)],
            }),
          ],
        },
      ],
      feed({}),
      null,
    );
    expect(block.items[0].fix).toBe('none');
    expect(block.state).toBe('attention');
    expect(block.exploitedImages).toBe(1);
  });

  it('lists a build once with every cluster that runs it', () => {
    const one = image({
      image: 'quay.io/x/y:1',
      findings: [crit('CVE-6', null)],
    });
    const block = buildExposure(
      [
        { clusterName: 'a', images: [one] },
        { clusterName: 'b', images: [one] },
      ],
      feed({}),
      null,
    );
    expect(block.items).toHaveLength(1);
    expect(block.items[0].clusters).toEqual(['a', 'b']);
  });

  it('never reads missing findings or an unreadable cluster as clean', () => {
    const block = buildExposure(
      [
        { clusterName: 'gone', images: null },
        {
          clusterName: 'b',
          images: [
            image({ image: 'quay.io/x/y:1', assessed: false, findings: [] }),
            image({
              image: 'mine:1',
              group: 'customer',
              assessed: false,
              findings: [],
            }),
          ],
        },
      ],
      null,
      null,
    );
    expect(block.state).toBe('attention');
    expect(block.reason).toMatch(/could not be read/);
    expect(block.notAssessed).toBe(1);
    expect(block.unreachableClusters).toEqual(['gone']);
  });

  it('finds the release’s Flui image by its tag when the release names no digest', () => {
    const running = image({
      component: 'flui-api',
      image: 'ghcr.io/flui-cloud/core:0.16.0-rc.5',
      digest: D(4),
      findings: [crit('GO-2', '1.26.9')],
    });
    const block = buildExposure(
      [{ clusterName: 'control', images: [running] }],
      feed({
        [D(5)]: {
          image: `ghcr.io/flui-cloud/core:0.16.0@${D(5)}`,
          findings: [],
        },
      }),
      { version: '0.16.0', images: ['ghcr.io/flui-cloud/core:0.16.0'] },
    );
    expect(block.items[0].fix).toBe('platform-update');
  });

  it('recognises a release that replaces an upstream image with Flui’s rebuild', () => {
    const kopia = image({
      component: 'kopia',
      image: `kopia/kopia:0.23.1@${D(6)}`,
      digest: D(6),
      findings: [crit('CVE-7', '1.1', true)],
    });
    const plugin = image({
      component: 'barman-cloud',
      image: 'registry.hub.docker.com/dalibo/cnpg-pgbackrest-sidecar:0.0.3',
      digest: D(7),
      findings: [crit('CVE-8', '2')],
    });
    const block = buildExposure(
      [{ clusterName: 'control', images: [kopia, plugin] }],
      feed({
        [D(8)]: {
          image: `ghcr.io/flui-cloud/kopia:0.23.1@${D(8)}`,
          findings: [],
        },
        [D(9)]: {
          image: `ghcr.io/flui-cloud/cnpg-pgbackrest-sidecar:0.0.3@${D(9)}`,
          findings: [],
        },
      }),
      {
        version: '0.16.0-rc.6',
        images: [
          `ghcr.io/flui-cloud/kopia:0.23.1@${D(8)}`,
          `ghcr.io/flui-cloud/cnpg-pgbackrest-sidecar:0.0.3@${D(9)}`,
        ],
      },
    );
    expect(block.items.map((i) => i.fix)).toEqual([
      'platform-update',
      'platform-update',
    ]);
    expect(block.update).toEqual({ version: '0.16.0-rc.6', fixes: 2 });
  });

  it('never counts a finding Flui declared the image not affected by', () => {
    const notAffected = {
      justification: 'vulnerable_code_not_present',
      statement: 'The image never runs the affected client.',
    };
    const block = buildExposure(
      [
        {
          clusterName: 'control',
          images: [
            image({
              image: `ghcr.io/flui-cloud/core:0.16.0@${D(4)}`,
              findings: [
                { ...crit('CVE-9', '2', true), notAffected },
                { ...crit('CVE-10', '3'), notAffected },
              ],
            }),
          ],
        },
      ],
      feed({}),
      null,
    );
    expect(block.items).toEqual([]);
    expect(block.exploited).toBe(0);
    expect(block.state).toBe('ok');
  });
});
