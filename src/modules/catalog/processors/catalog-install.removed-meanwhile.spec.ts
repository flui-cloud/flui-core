jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('libsodium-wrappers', () => ({}));

import { CatalogInstallProcessor } from './catalog-install.processor';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { CatalogAppType } from '../enums/catalog-app-type.enum';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';

type Moment = 'before' | 'dependencies' | 'deploying' | 'configuring' | 'never';

function harness(removedAt: Moment, already: object[] = []) {
  const install: Record<string, any> = {
    id: 'i1',
    slug: 'shop',
    displayName: 'Shop',
    clusterId: 'c1',
    status:
      removedAt === 'before'
        ? CatalogInstallStatus.UNINSTALLING
        : CatalogInstallStatus.PENDING,
    applicationIds: [],
    dependencyInstallIds: [],
    dependencyChoices: [],
    options: {},
  };
  const reaches = async (moment: Moment) => {
    if (moment === removedAt)
      install.status = CatalogInstallStatus.UNINSTALLING;
  };
  const leaving = () => install.status === CatalogInstallStatus.UNINSTALLING;
  const operation: Record<string, any> = {};
  const create = jest.fn(async () => ({
    id: 'app-1',
    name: 'Shop',
    slug: 's',
  }));
  const uninstalls = { clearLate: jest.fn() };
  const proc = Object.create(CatalogInstallProcessor.prototype);
  Object.assign(proc, {
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    installRepo: {
      findById: jest.fn(async () => ({ ...install })),
      isWanted: jest.fn(async () => !leaving()),
      update: jest.fn(async (_id: string, data: object) => {
        Object.assign(install, data);
      }),
      updateStatus: jest.fn(async (_id: string, status: string) => {
        // The original wrote it whatever the install said.
        if (leaving()) return false;
        install.status = status;
        return true;
      }),
    },
    definitionRepo: {
      findById: async () => ({
        manifest: {
          spec: {
            type: CatalogAppType.STANDALONE,
            image: { repository: 'x', tag: '1' },
            env: [],
            ports: [],
            dependencies: [{ ref: 'postgresql', as: 'db' }],
          },
        },
      }),
    },
    dependencyResolver: {
      resolveAll: jest.fn(async (...args: any[]) => {
        await args[5]?.onInstalled?.('dep-1');
        await reaches('dependencies');
        return {
          resolved: [],
          dedicatedInstallIds: ['dep-1'],
          secretKeysByAlias: {},
          secretNameByAlias: {},
        };
      }),
    },
    placementOf: async () => ({ namespace: 'p-web', project: { id: 'p1' } }),
    allowMasterPlacementFor: async () => false,
    isTrialArea: async () => false,
    resolveEnv: () => [],
    buildTemplateContext: () => ({ env: {} }),
    substituteEnvValuesWithDeps: () => [],
    buildCreateApplicationDto: () => ({}),
    buildImageRef: () => 'x:1',
    applicationRepo: {
      findByCatalogInstall: async () => already,
      update: jest.fn(),
    },
    applicationService: { create },
    deployConfig: {
      getCatalogInstallWaitTimeoutMs: () => 1,
      getCatalogInstallPollIntervalMs: () => 1,
    },
    deployService: {
      triggerDeployWithImage: jest.fn(async () => ({ id: 'd1' })),
    },
    waitForDeployOperation: async () => {
      await reaches('deploying');
      return { ok: true };
    },
    maybeCreateEndpoint: jest.fn(),
    maybeRunPostInstall: jest.fn(() => reaches('configuring')),
    uninstalls,
    updateOperation: jest.fn(
      async (_id: string, status: string, _p, _s, error?: string) => {
        operation.status = status;
        operation.error = error;
      },
    ),
  });
  const run = () =>
    proc
      .handleInstall({ data: { installId: 'i1', operationId: 'op-1' } })
      .catch(() => undefined);
  return { run, proc, install, operation, create, uninstalls };
}

describe('an install removed while it is being set up', () => {
  it.each(['before', 'dependencies'] as const)(
    'creates no application when it is removed %s',
    async (moment) => {
      const t = harness(moment);
      await t.run();
      expect(t.create).not.toHaveBeenCalled();
      expect(t.install.status).toBe(CatalogInstallStatus.UNINSTALLING);
      expect(t.operation.status).toBe(OperationStatus.FAILED);
      expect(t.operation.error).toMatch(/removed before/);
    },
  );

  it.each(['deploying', 'configuring'] as const)(
    'stays removed, with what it made taken back, when it comes while %s',
    async (moment) => {
      const t = harness(moment);
      await t.run();
      expect(t.install.status).toBe(CatalogInstallStatus.UNINSTALLING);
      expect(t.operation.status).toBe(OperationStatus.FAILED);
      expect(t.uninstalls.clearLate).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'i1',
          applicationIds: ['app-1'],
          dependencyInstallIds: ['dep-1'],
        }),
      );
      if (moment === 'deploying') {
        expect(t.proc.maybeCreateEndpoint).not.toHaveBeenCalled();
      }
    },
  );

  it('records a database installed for it before waiting for it', async () => {
    const t = harness('dependencies');
    await t.run();
    expect(t.install.dependencyInstallIds).toEqual(['dep-1']);
  });

  it('changes nothing for an install nobody interrupts', async () => {
    const t = harness('never');
    await t.run();
    expect(t.install.status).toBe(CatalogInstallStatus.RUNNING);
    expect(t.operation.status).toBe(OperationStatus.COMPLETED);
    expect(t.uninstalls.clearLate).not.toHaveBeenCalled();
  });

  it.each([
    ['once it was deployed', { imageRef: 'x:0' }, 'x:0'],
    ['before it was deployed', { sourceConfig: { imageRef: 'x:0' } }, 'x:0'],
    ['with nothing recorded', {}, 'x:1'],
  ])(
    'goes on with the image it began with when it is taken up again %s',
    async (_when, recorded, image) => {
      const t = harness('never', [
        { id: 'app-1', name: 'Shop', slug: 's', ...recorded },
      ]);
      await t.run();
      expect(t.create).not.toHaveBeenCalled();
      expect(t.proc.deployService.triggerDeployWithImage).toHaveBeenCalledWith(
        'app-1',
        image,
        undefined,
        expect.anything(),
      );
    },
  );
});
