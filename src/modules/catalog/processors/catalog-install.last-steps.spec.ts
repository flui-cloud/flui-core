jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { CatalogInstallProcessor } from './catalog-install.processor';

const step = (name: string, command = name, extra: object = {}) => ({
  name,
  exec: { command: [command] },
  ...extra,
});

interface World {
  steps: object[];
  exec?: (command: string) => Promise<string>;
  deploy?: { ok: boolean; error?: string };
  install?: object;
  already?: object[];
  address?: string;
  auth?: object;
  composed?: boolean;
  env?: object[];
  register?: () => Promise<object>;
}

function world(w: World) {
  const happened: string[] = [];
  const install: Record<string, any> = {
    id: 'i1',
    slug: 'shop',
    displayName: 'Shop',
    clusterId: 'c1',
    status: CatalogInstallStatus.PENDING,
    applicationIds: [],
    dependencyChoices: [],
    options: {},
    resume: null,
    ...w.install,
  };
  const operation: Record<string, any> = {};
  const resolveAll = jest.fn(async () => ({
    resolved: [],
    dedicatedInstallIds: [],
    secretKeysByAlias: {},
    secretNameByAlias: {},
  }));
  const create = jest.fn(async () => ({ id: 'a1', name: 'Shop', slug: 's' }));
  const createEndpoint = jest.fn(async () => {
    happened.push('address');
    return { id: 'e1', fqdn: 'shop.example.com' };
  });
  const sleep = jest.fn(async () => undefined);
  const appUpdate = jest.fn();
  const register = jest.fn(
    w.register ??
      (async () => ({
        issuer: 'https://login.example.com',
        app: { appId: 'o1', clientId: 'c1', clientSecret: 'shh' },
        projectId: 'op1',
      })),
  );
  const self = Object.assign(Object.create(CatalogInstallProcessor.prototype), {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    sleep,
    installRepo: {
      findById: async () => ({ ...install }),
      isWanted: async () =>
        install.status !== CatalogInstallStatus.UNINSTALLING,
      update: async (_: string, data: object) =>
        void Object.assign(install, data),
      updateStatus: async (
        _: string,
        status: string,
        errorMessage?: string,
      ) => {
        if (install.status === CatalogInstallStatus.UNINSTALLING) return false;
        Object.assign(install, { status, errorMessage });
        return true;
      },
    },
    definitionRepo: {
      findById: async () => ({
        manifest: {
          spec: w.composed
            ? {
                type: CatalogAppType.COMPOSED,
                components: [
                  {
                    name: 'web',
                    image: { repository: 'x', tag: '1' },
                    env: [],
                    ports: [{ internal: 80, expose: true }],
                  },
                ],
                postInstall: w.steps,
                auth: w.auth,
              }
            : {
                type: CatalogAppType.STANDALONE,
                image: { repository: 'x', tag: '1' },
                env: [],
                ports: [{ internal: 80, expose: true }],
                dependencies: [{ ref: 'postgresql', as: 'db' }],
                postInstall: w.steps,
                auth: w.auth,
              },
        },
      }),
    },
    dependencyResolver: { resolveAll },
    placementOf: async () => ({ namespace: 'p-web', project: { id: 'p1' } }),
    clusterRepository: { findOne: async () => null },
    isWithoutBackups: async () => false,
    buildComponentCreateDto: () => ({}),
    createComposedComponentEndpoint: async () => void happened.push('address'),
    templateResolver: { resolve: (value: string) => value },
    allowMasterPlacementFor: async () => false,
    isTrialArea: async () => false,
    resolveEnv: () => [],
    buildTemplateContext: () => ({ env: {} }),
    substituteEnvValuesWithDeps: () => [],
    buildCreateApplicationDto: () => ({}),
    buildImageRef: () => 'x:1',
    applicationRepo: {
      findByCatalogInstall: async () => w.already ?? [],
      findById: async () => ({
        slug: 's',
        k8sNamespace: 'p-web',
        env: w.env ?? [],
      }),
      update: appUpdate,
    },
    registerOidcClient: register,
    encryptionService: { encrypt: (v: string) => `enc:${v}` },
    applicationService: { create },
    deployConfig: {
      getCatalogInstallWaitTimeoutMs: () => 1,
      getCatalogInstallPollIntervalMs: () => 1,
    },
    deployService: { triggerDeployWithImage: async () => ({ id: 'd1' }) },
    waitForDeployOperation: async () => w.deploy ?? { ok: true },
    clusterDnsZoneService: { getZoneAssignment: async () => null },
    appEndpointService: {
      createEndpoint,
      listByApplicationId: async () => (w.address ? [{ fqdn: w.address }] : []),
    },
    appEndpointReconciliationService: { reconcile: async () => undefined },
    kubernetesService: {
      execInPod: async (...args: any[]) => {
        happened.push(args[4][0]);
        return w.exec ? w.exec(args[4][0]) : 'ok';
      },
    },
    getClusterKubeconfigContent: async () => 'kubeconfig',
    uninstalls: { clearLate: jest.fn() },
    updateOperation: async (
      _: string,
      status: string,
      _p: any,
      _s: any,
      error?: string,
    ) => void Object.assign(operation, { status, error }),
  });
  return {
    install,
    operation,
    happened,
    resolveAll,
    create,
    createEndpoint,
    sleep,
    appUpdate,
    register,
    run: () =>
      self
        .handleInstall({ data: { installId: 'i1', operationId: 'op' } })
        .catch((e: Error) => e),
  };
}

describe('the last steps of an install', () => {
  it('creates the administrator before the app has an address', async () => {
    const t = world({
      steps: [step('admin'), step('domain', 'at {{install.resolvedFqdn}}')],
    });
    await t.run();
    expect(t.happened).toEqual(['admin', 'address', 'at shop.example.com']);
    expect(t.install.status).toBe(CatalogInstallStatus.RUNNING);
    expect(t.install.resume).toBeNull();
  });

  it('tries again one that fails at first', async () => {
    let tries = 0;
    const t = world({
      steps: [step('admin')],
      exec: async () => {
        if (++tries < 3) throw new Error('not listening yet');
        return 'ok';
      },
    });
    await t.run();
    expect(tries).toBe(3);
    expect(t.install.status).toBe(CatalogInstallStatus.RUNNING);
  });

  it('is not installed, and has no address, when one never succeeds', async () => {
    const t = world({
      steps: [step('first'), step('admin')],
      exec: async (command) => {
        if (command === 'admin') {
          throw new Error(
            'exec failed: command terminated with non-zero exit code: error executing command [/bin/sh -c login --secret hunter2], exit code 1 — password too short',
          );
        }
        return 'ok';
      },
    });
    await t.run();
    expect(t.createEndpoint).not.toHaveBeenCalled();
    expect(t.install.status).toBe(CatalogInstallStatus.FAILED);
    expect(t.operation.status).toBe(OperationStatus.FAILED);
    expect(t.install.errorMessage).toContain('the step "admin" failed');
    expect(t.install.errorMessage).toContain('password too short');
    expect(t.install.errorMessage).not.toContain('hunter2');
    expect(t.install.resume).toEqual({
      stoppedAt: 'step',
      step: 'admin',
      reason: expect.stringContaining('password too short'),
      tries: 0,
      done: ['first'],
    });
  });

  it('is installed all the same without an optional feature', async () => {
    const t = world({
      steps: [
        step('theme', 'theme', { when: { authMode: 'native' } }),
        step('login', '{{oidc.clientId}}'),
      ],
    });
    await t.run();
    expect(t.happened).toEqual(['theme', 'address']);
    expect(t.install.status).toBe(CatalogInstallStatus.RUNNING);
  });

  it('remembers that it was still starting', async () => {
    const t = world({
      steps: [step('admin')],
      deploy: { ok: false, error: 'still downloading' },
    });
    await t.run();
    expect(t.install.status).toBe(CatalogInstallStatus.FAILED);
    expect(t.install.resume).toEqual({
      stoppedAt: 'start',
      tries: 0,
      done: [],
    });
  });

  it('goes on from where it stopped and makes nothing twice', async () => {
    const t = world({
      steps: [step('first'), step('admin')],
      already: [{ id: 'a1', name: 'Shop', slug: 's' }],
      address: 'shop.example.com',
      install: {
        applicationIds: ['a1'],
        resume: { stoppedAt: 'step', tries: 1, done: ['first'] },
      },
    });
    await t.run();
    expect(t.happened).toEqual(['admin']);
    expect(t.resolveAll).not.toHaveBeenCalled();
    expect(t.create).not.toHaveBeenCalled();
    expect(t.createEndpoint).not.toHaveBeenCalled();
    expect(t.install.status).toBe(CatalogInstallStatus.RUNNING);
    expect(t.install.resume).toBeNull();
  });

  it('stops trying when the app is removed meanwhile', async () => {
    const t = world({
      steps: [step('admin')],
      exec: async () => {
        t.install.status = CatalogInstallStatus.UNINSTALLING;
        throw new Error('gone');
      },
    });
    await t.run();
    expect(t.happened).toEqual(['admin']);
    expect(t.install.status).toBe(CatalogInstallStatus.UNINSTALLING);
    expect(t.install.resume).toBeNull();
  });

  describe('with a sign-in for each person', () => {
    const auth = {
      default: 'oidc',
      oidc: {
        redirectPaths: ['/sign-in/back'],
        envMapping: { clientId: 'ID', clientSecret: 'SECRET' },
      },
    };

    it.each([
      ['one part', false],
      ['several parts', true],
    ])(
      'is not finished for an app of %s, and still runs the steps that need none',
      async (_, composed) => {
        const w = world({
          composed,
          steps: [
            step('tell', 'tell {{oidc.clientId}}', {
              when: { authMode: 'oidc' },
            }),
            step('office', 'office', { when: { option: 'office' } }),
          ],
          auth,
          install: {
            resolvedFqdn: 'shop.example.com',
            options: { office: true },
          },
          register: async () => {
            throw new Error('No answer.');
          },
        });
        await w.run();
        expect(w.happened).toContain('office');
        expect(w.happened.join()).not.toContain('tell');
        expect(w.install).toMatchObject({
          status: CatalogInstallStatus.FAILED,
          resume: { step: 'Sign-in for each person', done: ['office'] },
        });
      },
    );

    it('gives an app of one part its own sign-in', async () => {
      const w = world({ steps: [], auth });
      await w.run();
      expect(w.register).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'i1' }),
        'shop.example.com',
        ['https://shop.example.com/sign-in/back'],
      );
      expect(w.appUpdate).toHaveBeenCalledWith('a1', {
        env: [
          { name: 'ID', value: 'c1' },
          { name: 'SECRET', value: 'enc:shh', secret: true },
        ],
      });
      expect(w.install).toMatchObject({
        status: CatalogInstallStatus.RUNNING,
        oidcAppId: 'o1',
      });
    });

    it('leaves the app’s own sign-in to who asked for it', async () => {
      const w = world({ steps: [], auth, install: { authMode: 'native' } });
      await w.run();
      expect(w.register).not.toHaveBeenCalled();
    });

    it('is not finished, and says why, when the sign-in cannot be made', async () => {
      const w = world({
        steps: [],
        auth,
        register: async () => {
          throw new Error('No answer.');
        },
      });
      await w.run();
      expect(w.install).toMatchObject({
        status: CatalogInstallStatus.FAILED,
        resume: {
          stoppedAt: 'step',
          step: 'Sign-in for each person',
          reason: 'No answer. Until this works, the app uses its own password.',
        },
      });
    });

    it('asks for an address with https', async () => {
      const w = world({ steps: [], auth, install: { requestedTls: false } });
      await w.run();
      expect(w.install.errorMessage).toContain('a public address with https');
      expect(w.register).not.toHaveBeenCalled();
    });

    it.each([
      ['keeps the client the app already knows', [{ name: 'ID' }], 0],
      ['makes another for an app that was never told', [], 1],
    ])('taken up again, %s', async (_, env, made) => {
      const w = world({
        steps: [],
        auth,
        env,
        already: [{ id: 'a1', name: 'Shop', slug: 's' }],
        address: 'shop.example.com',
        install: { oidcAppId: 'o0', resolvedFqdn: 'shop.example.com' },
      });
      await w.run();
      expect(w.register).toHaveBeenCalledTimes(made);
      expect(w.install.status).toBe(CatalogInstallStatus.RUNNING);
    });
  });
});
