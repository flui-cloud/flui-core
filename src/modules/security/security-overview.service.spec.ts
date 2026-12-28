jest.mock('@kubernetes/client-node', () => ({}));
import { RELEASE } from '../../config/release.config';
import { SecurityOverviewService } from './security-overview.service';
import { NO_SIGN_INS } from './security-overview.core';

describe('SecurityOverviewService', () => {
  const calls: string[] = [];
  const feed = {
    feed: jest.fn(async (force: boolean) => {
      calls.push(`file${force ? ' (check)' : ''}`);
      return null;
    }),
    forCluster: jest.fn(async () => {
      calls.push('cluster');
      return { images: [] };
    }),
  };
  const repo = (value: unknown) => ({
    find: jest.fn().mockResolvedValue(value),
    findOne: jest.fn().mockResolvedValue(null),
    count: jest.fn().mockResolvedValue(0),
  });
  const apps = { find: jest.fn() };
  const service = new SecurityOverviewService(
    repo([{ id: 'c1', name: 'control', nodes: [] }]) as never,
    repo(null) as never,
    repo(0) as never,
    repo(0) as never,
    feed as never,
    { view: jest.fn().mockRejectedValue(new Error('down')) } as never,
    { listConcessions: jest.fn().mockResolvedValue([]) } as never,
    { getManifest: jest.fn().mockRejectedValue(new Error('offline')) } as never,
    { listNodes: jest.fn() } as never,
    { decrypt: jest.fn() } as never,
    { signIns: jest.fn().mockResolvedValue(NO_SIGN_INS) } as never,
    apps as never,
  );

  beforeEach(() => {
    calls.length = 0;
  });

  it('re-reads the file before reading the clusters on a check', async () => {
    await service.overview(
      'u1',
      { infrastructure: true, access: false, canRevoke: false },
      true,
    );
    expect(calls).toEqual(['file (check)', 'cluster']);
  });

  it('reads nothing of the infrastructure for whoever only sees access', async () => {
    const o = await service.overview('u1', {
      infrastructure: false,
      access: true,
      canRevoke: false,
    });
    expect(calls).toEqual([]);
    expect(o.exposure).toBeUndefined();
    expect(o.nodeHygiene).toBeUndefined();
    expect(o.clusters).toBeUndefined();
    expect(o.access?.state).toBe('ok');
  });
});

describe('SecurityOverviewService.boundaries', () => {
  it('names the applications and what is wrong, never a value', async () => {
    const find = jest.fn().mockResolvedValue([
      {
        id: 'app-1',
        slug: 'web',
        category: 'user',
        clusterId: 'c1',
        env: [
          { name: 'TOKEN', value: 'plain-value' },
          {
            name: 'CERT',
            externalSecretRef: { secretName: 'wildcard-tls', key: 'tls.key' },
          },
        ],
        labels: { app: 'other-value' },
        metadata: {},
      },
    ]);
    const service = new (SecurityOverviewService as unknown as new (
      ...args: unknown[]
    ) => SecurityOverviewService)(...new Array<undefined>(11).fill(undefined), {
      find,
    });
    const review = await service.boundaries();
    expect(review.foreignSecrets).toMatchObject([{ id: 'app-1', slug: 'web' }]);
    expect(review.reservedLabels).toMatchObject([{ id: 'app-1' }]);
    expect(JSON.stringify(review)).not.toMatch(/plain-value|other-value/);
    expect(find.mock.calls[0][0].where).toHaveProperty('deletedAt');
  });
});

describe('SecurityOverviewService.releasedExposure', () => {
  const D = (n: number) => `sha256:${String(n).repeat(64)}`;
  const NEXT = '99.0.0';
  const running = {
    group: 'system',
    namespace: 'kube-system',
    component: 'traefik',
    container: 'traefik',
    image: `rancher/mirrored-library-traefik:3.6.13@${D(1)}`,
    digest: D(1),
    assessed: true,
    findings: [
      {
        id: 'GO-1',
        severity: 'critical',
        package: 'brotli',
        installed: '1.2.6',
        fixedIn: '1.2.7',
        kev: true,
      },
    ],
  };
  const fixed = `rancher/mirrored-library-traefik:3.7.19@${D(2)}`;

  const serviceWith = (published: string[]) => {
    const images = {
      [D(1)]: { image: running.image, findings: running.findings },
      [D(2)]: { image: fixed, findings: [] },
      ...Object.fromEntries(
        published.map((ref, i) => [
          D(i + 3),
          { image: `${ref}@${D(i + 3)}`, findings: [] },
        ]),
      ),
    };
    const vulnerabilities = {
      format: 'flui.vulnerabilities/v1',
      generatedAt: '2026-12-12T03:23:00.000Z',
      images,
    };
    return new SecurityOverviewService(
      {
        find: jest.fn().mockResolvedValue([{ id: 'c1', name: 'control' }]),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        feed: jest.fn().mockResolvedValue(vulnerabilities),
        forCluster: jest.fn().mockResolvedValue({ images: [running] }),
      } as never,
      {} as never,
      {} as never,
      {
        getManifest: jest.fn().mockResolvedValue({
          manifest: {
            releases: [
              { version: RELEASE.version, images: {} },
              {
                version: NEXT,
                images: { fluiApi: NEXT, fluiWeb: NEXT, fluiAuthz: '0.8.1' },
                components: { images: [fixed] },
              },
            ],
          },
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  };

  it('offers a release whose images are out as the fix', async () => {
    const { exposure, read } = await serviceWith([
      `ghcr.io/flui-cloud/core:${NEXT}`,
      `ghcr.io/flui-cloud/dashboard:${NEXT}`,
      'ghcr.io/flui-cloud/flui-authz:0.8.1',
    ]).releasedExposure();
    expect(read).toBe(true);
    expect(exposure.update).toEqual({ version: NEXT, fixes: 1 });
  });

  it('does not offer a release the index names before its images are out', async () => {
    const { exposure, read } = await serviceWith([
      'ghcr.io/flui-cloud/flui-authz:0.8.1',
    ]).releasedExposure();
    expect(read).toBe(true);
    expect(exposure.update).toBeNull();
    expect(exposure.items[0].fix).toBe('upstream');
  });
});
