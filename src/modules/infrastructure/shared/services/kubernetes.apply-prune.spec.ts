const create = jest.fn();
const patch = jest.fn();
const read = jest.fn();

jest.mock('@kubernetes/client-node', () => ({
  loadAllYaml: (yaml: string) =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require('js-yaml') as { loadAll: (s: string) => unknown[] }).loadAll(yaml),
  KubernetesObjectApi: { makeApiClient: () => ({ create, patch, read }) },
  KubeConfig: class {},
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));

import { KubernetesService } from './kubernetes.service';

describe('applying an application manifest over the one a restore left', () => {
  let service: KubernetesService;

  const rendered = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: probe
  namespace: p-personal
spec:
  replicas: 1
  template:
    spec:
      containers:
        - name: probe
          image: oven/bun:1.4.5-alpine
      volumes:
        - name: data
`;

  const restored = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: 'probe', namespace: 'p-personal' },
    spec: {
      replicas: 1,
      template: {
        spec: {
          initContainers: [{ name: 'flui-restore-data' }],
          containers: [{ name: 'probe', image: 'oven/bun:1.4.5-alpine' }],
          volumes: [{ name: 'data' }, { name: 'flui-restore-kopia-work' }],
        },
      },
    },
  };

  const live = (previous: unknown) => ({
    metadata: {
      annotations: {
        'kubectl.kubernetes.io/last-applied-configuration':
          JSON.stringify(previous),
      },
    },
  });

  const patchedBody = () => patch.mock.calls[0][0];

  beforeEach(() => {
    create
      .mockReset()
      .mockRejectedValue(Object.assign(new Error('exists'), { code: 409 }));
    patch.mockReset().mockResolvedValue({ body: {} });
    read.mockReset().mockResolvedValue(live(restored));
    service = new KubernetesService();
    jest
      .spyOn(
        service as unknown as { loadKubeconfig: () => unknown },
        'loadKubeconfig',
      )
      .mockReturnValue({});
    jest.spyOn(service['logger'], 'log').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('removes the init container the row no longer renders, so the volume list it replaces stays valid', async () => {
    await service.applyManifest('kc', rendered, { pruneDroppedFields: true });

    const podSpec = patchedBody().spec.template.spec;
    expect(podSpec.initContainers).toBeNull();
    expect(podSpec.volumes).toEqual([{ name: 'data' }]);
  });

  it('records the new render as the last one applied', async () => {
    await service.applyManifest('kc', rendered, { pruneDroppedFields: true });

    const recorded = JSON.parse(
      patchedBody().metadata.annotations[
        'kubectl.kubernetes.io/last-applied-configuration'
      ],
    );
    expect(recorded.spec.template.spec.initContainers).toBeUndefined();
  });

  it('patches only what it is given unless asked to prune', async () => {
    await service.applyManifest('kc', rendered);

    expect(read).not.toHaveBeenCalled();
    expect(patchedBody().spec.template.spec).not.toHaveProperty(
      'initContainers',
    );
  });

  it('patches as before when the live object cannot be read', async () => {
    read.mockRejectedValue(new Error('timeout'));

    await service.applyManifest('kc', rendered, { pruneDroppedFields: true });

    expect(patchedBody().spec.template.spec).not.toHaveProperty(
      'initContainers',
    );
  });

  it('leaves other kinds to the plain merge patch', async () => {
    await service.applyManifest(
      'kc',
      `apiVersion: v1
kind: Service
metadata:
  name: probe
  namespace: p-personal
spec:
  ports:
    - port: 80
`,
      { pruneDroppedFields: true },
    );

    expect(read).not.toHaveBeenCalled();
  });
});
