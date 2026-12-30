jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));
jest.mock('jose', () => ({}));

import { RestoreAccessService } from './restore-access.service';

const patch = (kind: string, name: string, data: unknown) => ({
  apiVersion: 'v1',
  kind,
  metadata: { name, namespace: 'p-1' },
  data,
});

const row = (name: string, value = 'v') => ({ name, value });

function build(status = 'COMPLETED') {
  const app = {
    id: 'app-1',
    slug: 'db',
    clusterId: 'c1',
    k8sNamespace: 'p-1',
    imageRef: 'img@sha256:1',
    stackId: 'now',
    env: [row('POSTGRES_USER'), row('FLUI_PG_S3_KEY', 'key')],
  };
  const releases = [
    { id: 'r1', envSnapshot: app.env, configurationSealed: 'sealed' },
    { id: 'r2', envSnapshot: [row('POSTGRES_USER')], configurationSealed: 's' },
  ];
  const repo = (found: unknown) => ({
    findOne: jest.fn().mockResolvedValue(found),
    find: jest.fn().mockResolvedValue(found),
    update: jest.fn().mockResolvedValue({}),
    save: jest.fn(),
  });
  const apps = repo(app);
  const installs = repo({
    id: 'i1',
    envOverrides: { FLUI_PG_S3_KEY: 'key', POSTGRES_USER: 'v' },
  });
  const revisions = repo(releases);
  const deploys = {
    triggerDeployWithImage: jest.fn().mockResolvedValue({ id: 'o', status }),
  };
  const k8s = {
    getResource: jest.fn(async (_kc: string, kind: string) => ({
      data: {
        POSTGRES_USER: 'dg==',
        [kind === 'Secret' ? 'FLUI_PG_S3_KEY' : 'FLUI_PG_RESTORE']: 'a2V5',
      },
    })),
    mergePatchObject: jest.fn(),
  };
  const service = new RestoreAccessService(
    apps as never,
    installs as never,
    revisions as never,
    repo(null) as never,
    deploys as never,
    repo({ kubeconfigEncrypted: 'sealed' }) as never,
    { decrypt: () => 'kc' } as never,
    k8s as never,
  );
  return { service, k8s, apps, installs, revisions, deploys };
}

describe('the keys of the backups a restored database was given', () => {
  it('go from the install, the database and its releases, and nothing else of them is written', async () => {
    const { service, apps, installs, revisions } = build();
    await service.forget('FLUI_PG_', 'i1', ['app-1']);
    expect(installs.update).toHaveBeenCalledWith('i1', {
      envOverrides: { POSTGRES_USER: 'v' },
    });
    // The whole row would put back a stack it left meanwhile.
    expect(apps.save).not.toHaveBeenCalled();
    expect(apps.update).toHaveBeenCalledWith('app-1', {
      env: [row('POSTGRES_USER')],
    });
    expect(revisions.update.mock.calls).toEqual([
      [
        'r1',
        { envSnapshot: [row('POSTGRES_USER')], configurationSealed: null },
      ],
    ]);
  });

  it('leave the running database when it starts again', async () => {
    const { service, deploys } = build();
    expect(await service.restart('FLUI_PG_', ['app-1'], 'u1')).toBeNull();
    expect(deploys.triggerDeployWithImage).toHaveBeenCalledWith(
      'app-1',
      'img@sha256:1',
      'u1',
    );
  });

  it('are taken out of what the cluster keeps before it starts again, for everything beside it reads all of it', async () => {
    const { service, k8s, deploys } = build();
    await service.restart('FLUI_PG_', ['app-1']);
    expect(k8s.mergePatchObject.mock.calls).toEqual([
      ['kc', patch('Secret', 'db-secret', { FLUI_PG_S3_KEY: null })],
      ['kc', patch('ConfigMap', 'db-config', { FLUI_PG_RESTORE: null })],
    ]);
    const [last] = k8s.mergePatchObject.mock.invocationCallOrder.slice(-1);
    const [started] = deploys.triggerDeployWithImage.mock.invocationCallOrder;
    expect(last).toBeLessThan(started);
  });

  it('leave their names behind, empty, when it did not start again: the one that runs still asks for them', async () => {
    const { service, k8s } = build('FAILED');
    expect(await service.restart('FLUI_PG_', ['app-1'])).toMatch(
      /Deploy it again/,
    );
    expect(k8s.mergePatchObject.mock.calls.slice(2)).toEqual([
      ['kc', patch('Secret', 'db-secret', { FLUI_PG_S3_KEY: '' })],
      ['kc', patch('ConfigMap', 'db-config', { FLUI_PG_RESTORE: '' })],
    ]);
  });

  it.each([
    ['triggerDeployWithImage', /The data is back.*Deploy it again/],
    // They are still in its configuration, where a deploy leaves them.
    ['getResource', /could not be taken.*no answer.*Delete it/],
  ])(
    'never make a restore fail whose data is back: %s',
    async (what, words) => {
      const { service, k8s, deploys } = build();
      const broken = { ...deploys, ...k8s }[what] as jest.Mock;
      broken.mockRejectedValue(new Error('no answer'));
      expect(await service.restart('FLUI_PG_', ['app-1'])).toMatch(words);
    },
  );
});
