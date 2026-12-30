jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { CatalogInstallProcessor } from './catalog-install.processor';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import { CatalogSpec } from '../interfaces/catalog-manifest.interface';

function processor() {
  const execInPod = jest.fn().mockResolvedValue('created');
  const self = Object.create(CatalogInstallProcessor.prototype);
  Object.assign(self, {
    logger: { log: jest.fn(), warn: jest.fn() },
    installRepo: {
      findById: jest.fn().mockResolvedValue({ resolvedFqdn: '' }),
    },
    applicationRepo: {
      findById: jest
        .fn()
        .mockResolvedValue({ slug: 'gitea-ab12', k8sNamespace: 'user-x' }),
    },
    kubernetesService: { execInPod },
    getClusterKubeconfigContent: jest.fn().mockResolvedValue('kubeconfig'),
  });
  return {
    execInPod,
    run: (spec: CatalogSpec, appIdByComponent = new Map<string, string>()) =>
      (
        self as {
          maybeRunPostInstall(
            install: unknown,
            spec: CatalogSpec,
            primaryAppId: string,
            oidc: null,
            components: Record<string, never>,
            appIdByComponent: Map<string, string>,
          ): Promise<void>;
        }
      ).maybeRunPostInstall(
        { id: 'i1', clusterId: 'c1', options: {} },
        spec,
        'app-1',
        null,
        {},
        appIdByComponent,
      ),
  };
}

function standalone(postInstall: CatalogSpec['postInstall']): CatalogSpec {
  return {
    type: CatalogAppType.STANDALONE,
    image: { registry: 'docker.io', repository: 'x', tag: '1' },
    ports: [],
    postInstall,
  } as unknown as CatalogSpec;
}

describe('post-install steps of a standalone entry', () => {
  it('runs an exec step in the application container', async () => {
    const p = processor();
    await p.run(
      standalone([
        { name: 'create-admin', exec: { command: ['/bin/sh', '-c', 'echo'] } },
      ]),
    );
    expect(p.execInPod).toHaveBeenCalledWith(
      'kubeconfig',
      'user-x',
      'flui-app-id=app-1',
      'gitea-ab12',
      ['/bin/sh', '-c', 'echo'],
    );
  });

  it('skips a step gated on an option, since a standalone entry has none', async () => {
    const p = processor();
    await p.run(
      standalone([
        {
          name: 'only-with-option',
          when: { option: 'extra' },
          exec: { command: ['true'] },
        },
      ]),
    );
    expect(p.execInPod).not.toHaveBeenCalled();
  });
});

describe('post-install steps of an install copied from another one', () => {
  it('runs in the parts of the copy what needs nothing the copy does not have', async () => {
    const execInPod = jest.fn().mockResolvedValue('');
    const parts = { 'app-7': 'web', 'app-8': 'worker' };
    const exec = (component: string, command: string) => ({
      name: command,
      exec: { component, command: [command] },
    });
    const self = Object.assign(
      Object.create(CatalogInstallProcessor.prototype),
      {
        logger: { log: jest.fn(), warn: jest.fn() },
        installRepo: {
          findById: async () => ({
            id: 'i2',
            clusterId: 'c1',
            options: {},
            applicationIds: Object.keys(parts),
          }),
        },
        definitionRepo: {
          findById: async () => ({
            manifest: {
              spec: {
                type: CatalogAppType.COMPOSED,
                components: [
                  { name: 'worker' },
                  { name: 'web', ports: [{ internal: 80, expose: true }] },
                ],
                postInstall: [
                  exec('worker', 'setup {{components.web.host}}'),
                  { name: 'first', exec: { command: ['main'] } },
                  exec('web', 'domain {{ install.resolvedFqdn }}'),
                  exec('web', 'login {{oidc.clientId}}'),
                  { name: 'call', http: { method: 'GET', path: '/' } },
                ],
              },
            },
          }),
        },
        applicationRepo: {
          findById: async (id: keyof typeof parts) => ({
            slug: `${parts[id]}-c0d3x1`,
            k8sNamespace: 'i-shop-c0d3x1',
            metadata: { composedComponent: parts[id] },
          }),
        },
        kubernetesService: { execInPod },
        getClusterKubeconfigContent: async () => 'kubeconfig',
      },
    ) as CatalogInstallProcessor;
    await self.finishCopy('i2');
    expect(execInPod.mock.calls.map((c) => [c[2], c[4]])).toEqual([
      [
        'flui-app-id=app-8',
        ['setup web-c0d3x1-svc.i-shop-c0d3x1.svc.cluster.local'],
      ],
      ['flui-app-id=app-7', ['main']],
    ]);

    execInPod.mockClear();
    await self.finishCopy('i2', { 'app-7': 'web-1a2b.lab.example.com' });
    expect(execInPod.mock.calls.map((c) => c[4])).toEqual([
      ['setup web-c0d3x1-svc.i-shop-c0d3x1.svc.cluster.local'],
      ['main'],
      ['domain web-1a2b.lab.example.com'],
    ]);
  });
});

describe('post-install steps of a copy of a database restored alone', () => {
  it('are none: they finish the application it is not', async () => {
    const execInPod = jest.fn().mockResolvedValue('');
    const self = Object.assign(
      Object.create(CatalogInstallProcessor.prototype),
      {
        logger: { log: jest.fn(), warn: jest.fn() },
        installRepo: {
          findById: async () => ({
            id: 'i3',
            options: {},
            applicationIds: ['app-9'],
            restored: { component: 'db' },
          }),
        },
        definitionRepo: {
          findById: async () => ({
            manifest: {
              spec: {
                type: CatalogAppType.COMPOSED,
                components: [
                  { name: 'db', image: { repository: 'postgres', tag: '17' } },
                  { name: 'web', ports: [{ internal: 80, expose: true }] },
                ],
                postInstall: [
                  { name: 'first', exec: { command: ['install.sh'] } },
                ],
              },
            },
          }),
        },
        applicationRepo: {
          findById: async () => ({
            slug: 'db-c0d3x1',
            k8sNamespace: 'i-shop-c0d3x1',
            metadata: { composedComponent: 'db' },
          }),
        },
        kubernetesService: { execInPod },
        getClusterKubeconfigContent: async () => 'kubeconfig',
      },
    ) as CatalogInstallProcessor;
    const run = jest.spyOn(self as any, 'maybeRunPostInstall');
    await self.finishCopy('i3');
    expect((run.mock.calls[0][1] as any).postInstall).toEqual([]);
    expect(execInPod).not.toHaveBeenCalled();
  });
});

describe('post-install steps of a composed entry', () => {
  const composed = (component: string): CatalogSpec =>
    ({
      type: CatalogAppType.COMPOSED,
      components: [],
      postInstall: [
        { name: 'create-admin', exec: { component, command: ['true'] } },
      ],
    }) as unknown as CatalogSpec;

  it('runs the command in the component it names', async () => {
    const p = processor();
    await p.run(
      composed('backend'),
      new Map([
        ['frontend', 'app-1'],
        ['backend', 'app-2'],
      ]),
    );
    expect(p.execInPod).toHaveBeenCalledWith(
      'kubeconfig',
      'user-x',
      'flui-app-id=app-2',
      'gitea-ab12',
      ['true'],
    );
  });

  it('skips a command for a component the install does not have', async () => {
    const p = processor();
    await p.run(composed('missing'), new Map([['frontend', 'app-1']]));
    expect(p.execInPod).not.toHaveBeenCalled();
  });
});
