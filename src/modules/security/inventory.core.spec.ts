import {
  buildInventory,
  componentOf,
  digestOf,
  groupOf,
  PodView,
} from './inventory.core';

const D1 = `sha256:${'a'.repeat(64)}`;
const D2 = `sha256:${'b'.repeat(64)}`;

const pod = (over: Partial<PodView>): PodView => ({
  namespace: 'flui-system',
  name: 'flui-api-7d9f8-abcde',
  labels: { 'pod-template-hash': '7d9f8' },
  namespaceLabels: { 'flui.cloud/scope': 'system' },
  owner: { kind: 'ReplicaSet', name: 'flui-api-7d9f8' },
  nodeName: 'master-0',
  containers: [
    {
      name: 'api',
      image: 'ghcr.io/flui-cloud/core:0.16.0',
      imageID: `ghcr.io/flui-cloud/core@${D1}`,
    },
  ],
  ...over,
});

describe('the inventory of what runs on a cluster', () => {
  it('sorts each workload into platform, system, catalog or customer', () => {
    expect(groupOf(pod({}))).toBe('platform');
    expect(
      groupOf(pod({ namespace: 'kube-system', namespaceLabels: {} })),
    ).toBe('system');
    expect(
      groupOf(
        pod({
          labels: { 'flui.cloud/catalog-app': 'umami', 'flui-app-id': 'x' },
        }),
      ),
    ).toBe('catalog');
    expect(
      groupOf(pod({ labels: { 'flui-app-id': 'x' }, namespaceLabels: {} })),
    ).toBe('customer');
  });

  it('names a Deployment, not its ReplicaSet', () => {
    expect(componentOf(pod({}))).toBe('flui-api');
    expect(
      componentOf(
        pod({ owner: { kind: 'StatefulSet', name: 'postgres' }, labels: {} }),
      ),
    ).toBe('postgres');
    expect(
      componentOf(
        pod({
          labels: {
            'flui.cloud/catalog-app': 'umami',
            'flui.cloud/catalog-install': 'umami-ab12',
          },
        }),
      ),
    ).toBe('umami-ab12');
  });

  it('reads the digest the node runs', () => {
    expect(digestOf(`docker.io/library/nginx@${D1}`)).toBe(D1);
    expect(digestOf(D2)).toBe(D2);
    expect(digestOf(null)).toBeNull();
  });

  it('counts replicas of the same build once, and tells two builds apart', () => {
    const items = buildInventory([
      pod({ name: 'a', nodeName: 'n1' }),
      pod({ name: 'b', nodeName: 'n2' }),
      pod({
        name: 'c',
        nodeName: 'n2',
        containers: [
          { name: 'api', image: 'ghcr.io/flui-cloud/core:0.16.0', imageID: D2 },
        ],
      }),
    ]);
    expect(items).toHaveLength(2);
    expect(items.find((i) => i.digest === D1)).toMatchObject({
      pods: 2,
      nodes: ['n1', 'n2'],
    });
    expect(items.find((i) => i.digest === D2)).toMatchObject({ pods: 1 });
  });

  it('lists platform first and customer last', () => {
    const items = buildInventory([
      pod({
        namespace: 'p-team',
        labels: { 'flui-app-id': 'x', app: 'web' },
        namespaceLabels: {},
      }),
      pod({}),
    ]);
    expect(items.map((i) => i.group)).toEqual(['platform', 'customer']);
  });
});
