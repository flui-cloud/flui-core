import { reviewBoundaries } from './boundary-review.util';

const app = (over: Record<string, unknown> = {}) =>
  ({
    id: 'app-1',
    slug: 'web',
    category: 'user',
    userId: 'u1',
    projectId: 'p1',
    clusterId: 'c1',
    k8sNamespace: 'user-u1',
    env: [],
    labels: {},
    metadata: {},
    ...over,
  }) as never;

const labelsOf = (over: Record<string, unknown>) =>
  reviewBoundaries([app(over)]).reservedLabels.flatMap((f) => f.problems);

describe('reviewBoundaries', () => {
  it('lists an app that mounts a certificate, and not one that reads its own Secret', () => {
    const mounting = (id: string, slug: string, secretName: string) =>
      app({
        id,
        slug,
        companions: { volumes: [{ name: 'v', secret: { secretName } }] },
      });
    const { foreignSecrets } = reviewBoundaries([
      mounting('a', 'wildcard', 'wildcard-example-com-tls'),
      mounting('b', 'web', 'web-secret'),
    ]);
    expect(foreignSecrets.map((f) => f.id)).toEqual(['a']);
  });

  it('accepts the Secret of a neighbour only on the same cluster', () => {
    const reader = app({
      env: [{ name: 'DB', externalSecretRef: { secretName: 'db-secret' } }],
    });
    const db = (clusterId: string) => app({ id: 'db', slug: 'db', clusterId });
    expect(reviewBoundaries([reader, db('c1')]).foreignSecrets).toEqual([]);
    expect(reviewBoundaries([reader, db('c2')]).foreignSecrets).toHaveLength(1);
  });

  it('leaves out what the catalog and attached services write', () => {
    expect(
      labelsOf({
        labels: {
          team: 'core',
          'flui.cloud/catalog-install': 'i1',
          'flui.cloud/db-engine': 'postgres',
          'flui.cloud/attached-to': 'app-2',
        },
        metadata: { catalogInstallId: 'i1' },
      }),
    ).toEqual([]);
    expect(labelsOf({ labels: { 'flui.cloud/attached-to': 'app-2' } })).toEqual(
      [],
    );
  });

  it.each([
    [{ labels: { app: 'other' } }, /label app replaces/],
    [{ labels: { 'flui-app-id': 'x' } }, /label flui-app-id replaces/],
    [{ labels: { 'flui.cloud/db-engine': 'postgres' } }, /no install created/],
    [{ labels: { 'flui.cloud/catalog-install': 'i1' } }, /its label names/],
    [{ metadata: { catalogInstallId: 'i1' } }, /its record names/],
    [
      {
        labels: { 'flui.cloud/catalog-install': 'i2' },
        metadata: { catalogInstallId: 'i1' },
      },
      /two different installs/,
    ],
  ])('lists %j', (over, message) => {
    expect(labelsOf(over)).toEqual([expect.stringMatching(message)]);
  });

  it('leaves out the parts of Flui itself, and rows with nothing stored', () => {
    const review = reviewBoundaries([
      app({ category: 'system', labels: { app: 'flui-api' } }),
      app({ labels: null, metadata: null, env: null }),
    ]);
    expect(review.reservedLabels).toEqual([]);
    expect(review.foreignSecrets).toEqual([]);
  });
});
