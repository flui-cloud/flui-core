jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('libsodium-wrappers', () => ({}));

import { CatalogInstallProcessor } from '../processors/catalog-install.processor';
import { CatalogInstallerService } from './catalog-installer.service';
import { BlockUsageService } from './block-usage.service';
import { CatalogUninstallService } from './catalog-uninstall.service';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';

const longAgo = new Date(Date.now() - 30 * 60_000);

/** Installs, their applications and a queue, with deletions that end when told to. */
function harness() {
  const installs: Record<string, any> = {};
  const apps: Record<string, any> = {};
  const operations: Record<string, any> = {};
  const jobs: Array<{ name: string; data: any; opts: any }> = [];
  const refuses = new Map<string, string>();

  const install = (id: string, appIds: string[], deps: string[] = []) => {
    installs[id] = {
      id,
      displayName: id,
      status: CatalogInstallStatus.RUNNING,
      applicationIds: appIds,
      dependencyInstallIds: deps,
      deletedAt: null,
    };
    for (const appId of appIds) {
      apps[appId] = {
        id: appId,
        name: appId,
        slug: appId,
        k8sNamespace: 'p-web',
        clusterId: 'c1',
        status: 'running',
        install: id,
        env: [],
      };
    }
  };
  const finish = (appId: string) => delete apps[appId];

  const installRepo = {
    findById: jest.fn(async (id: string) =>
      installs[id] && !installs[id].deletedAt ? { ...installs[id] } : null,
    ),
    findUninstalling: jest.fn(async () =>
      Object.values(installs).filter(
        (i) => !i.deletedAt && i.status === CatalogInstallStatus.UNINSTALLING,
      ),
    ),
    beginUninstall: jest.fn(async (id: string, operationId: string) => {
      if (installs[id].status === CatalogInstallStatus.UNINSTALLING) {
        return false;
      }
      Object.assign(installs[id], {
        status: CatalogInstallStatus.UNINSTALLING,
        operationId,
      });
      return true;
    }),
    reopenUninstall: jest.fn(
      async (id: string, previous: string | null, operationId: string) => {
        if ((installs[id].operationId ?? null) !== previous) return false;
        installs[id].operationId = operationId;
        return true;
      },
    ),
    listByCluster: jest.fn(async () => Object.values(installs)),
    update: jest.fn(async (id: string, patch: object) => {
      Object.assign(installs[id], patch);
    }),
  };
  const operationRepo = {
    create: (row: object) => ({ ...row }),
    save: jest.fn(async (row: any) => {
      row.id ??= `op-${Object.keys(operations).length + 1}`;
      row.createdAt ??= new Date();
      row.updatedAt = new Date();
      operations[row.id] = row;
      return row;
    }),
    findOne: jest.fn(async ({ where }: any) => operations[where.id] ?? null),
    update: jest.fn(async (where: any, patch: object) => {
      const id = typeof where === 'string' ? where : where.id;
      Object.assign(operations[id], patch, { updatedAt: new Date() });
    }),
    delete: jest.fn(async (id: string) => delete operations[id]),
  };
  const queue = {
    add: jest.fn(async (name: string, data: any, opts: any) =>
      jobs.push({ name, data, opts }),
    ),
    getJobs: jest.fn(async () => jobs),
  };
  const deployService = {
    deleteApplication: jest.fn(async (id: string) => {
      if (refuses.has(id)) throw new Error(refuses.get(id));
      if (apps[id]) apps[id].status = 'deleting';
      return { id: `del-${id}` };
    }),
  };
  const applicationsRepo = {
    findByCatalogInstall: jest.fn(async (id: string) =>
      Object.values(apps).filter((a) => a.install === id),
    ),
    findByClusterId: jest.fn(async () => Object.values(apps)),
    findByIdsLite: jest.fn(async (ids: string[]) =>
      ids.map((id) => apps[id]).filter(Boolean),
    ),
  };
  const logger = { log: () => {}, warn: () => {}, error: () => {} };

  const blockUsage = new BlockUsageService(
    applicationsRepo as never,
    installRepo as never,
    { decrypt: (v: string) => v } as never,
    { find: async () => [] } as never,
  );
  const installer = Object.create(CatalogInstallerService.prototype);
  Object.assign(installer, {
    logger,
    blockUsage,
    installQueue: queue,
    installRepo,
    operationRepo,
    applicationsRepo,
    deployService,
  });
  const processor = Object.create(CatalogInstallProcessor.prototype);
  Object.assign(processor, {
    logger,
    installRepo,
    operationRepo,
    applicationRepo: applicationsRepo,
    deployService,
    cleanupOidcClient: jest.fn(),
    uninstalls: new CatalogUninstallService(
      installRepo as never,
      applicationsRepo as never,
      deployService as never,
      installer,
      blockUsage,
      operationRepo as never,
      queue as never,
    ),
  });

  const runNext = async () => {
    const job = jobs.shift();
    if (job) await processor.handleUninstall({ data: job.data });
    return !!job;
  };
  return {
    install,
    finish,
    refuses,
    installs,
    apps,
    operations,
    jobs,
    runNext,
    processor,
    deployService,
    installer: installer as CatalogInstallerService,
  };
}

describe('uninstalling', () => {
  it('is not over while a component is still being removed', async () => {
    const t = harness();
    t.install('shop', ['web', 'db']);
    const { operation } = await t.installer.uninstall('shop');
    await t.runNext();
    t.finish('web');
    await t.runNext();

    expect(t.installs.shop.status).toBe(CatalogInstallStatus.UNINSTALLING);
    expect(t.installs.shop.deletedAt).toBeNull();
    expect(t.operations[operation.id].status).toBe(OperationStatus.IN_PROGRESS);

    t.finish('db');
    await t.runNext();
    expect(t.installs.shop.status).toBe(CatalogInstallStatus.UNINSTALLED);
    expect(t.operations[operation.id].status).toBe(OperationStatus.COMPLETED);
  });

  it('waits for the databases installed for it too', async () => {
    const t = harness();
    t.install('shop', ['web'], ['shop-db']);
    t.install('shop-db', ['pg']);
    await t.installer.uninstall('shop');
    await t.runNext();
    t.finish('web');
    for (let i = 0; i < 4; i++) await t.runNext();
    expect(t.installs['shop-db'].status).toBe(
      CatalogInstallStatus.UNINSTALLING,
    );
    expect(t.installs.shop.status).toBe(CatalogInstallStatus.UNINSTALLING);

    t.finish('pg');
    for (let i = 0; i < 4; i++) await t.runNext();
    expect(t.installs['shop-db'].status).toBe(CatalogInstallStatus.UNINSTALLED);
    expect(t.installs.shop.status).toBe(CatalogInstallStatus.UNINSTALLED);
  });

  it('answers a second request with the operation in progress', async () => {
    const t = harness();
    t.install('shop', ['web']);
    const first = await t.installer.uninstall('shop');
    const second = await t.installer.uninstall('shop');
    expect(second.operation.id).toBe(first.operation.id);
    expect(t.jobs).toHaveLength(1);
    expect(Object.keys(t.operations)).toHaveLength(1);
    expect(first.install.status).toBe(CatalogInstallStatus.UNINSTALLING);
  });

  it('gives two requests made at once the same operation', async () => {
    const t = harness();
    t.install('shop', ['web']);
    const [a, b] = await Promise.all([
      t.installer.uninstall('shop'),
      t.installer.uninstall('shop'),
    ]);
    expect(a.operation.id).toBe(b.operation.id);
    expect(t.jobs).toHaveLength(1);
  });

  it('says why when a component refuses to go, and stays open', async () => {
    const t = harness();
    t.install('shop', ['web']);
    t.refuses.set('web', 'web is part of the platform');
    const { operation } = await t.installer.uninstall('shop');
    await t.runNext();
    expect(t.installs.shop.status).toBe(CatalogInstallStatus.UNINSTALLING);
    expect(t.operations[operation.id].errorMessage).toMatch(
      /web is part of the platform/,
    );
  });
});

describe('the databases of an uninstall', () => {
  const setUp = () => {
    const t = harness();
    t.install('shop', ['web'], ['shop-db']);
    t.install('shop-db', ['pg']);
    return t;
  };
  const passes = async (t: ReturnType<typeof harness>, times = 4) => {
    for (let i = 0; i < times; i++) await t.runNext();
  };

  it('go only once the applications are gone', async () => {
    const t = setUp();
    const { operation } = await t.installer.uninstall('shop');
    await passes(t);
    expect(t.installs['shop-db'].status).toBe(CatalogInstallStatus.RUNNING);
    expect(operation.metadata).toMatchObject({
      attachedServices: [{ name: 'shop-db', catalogInstallId: 'shop-db' }],
    });
    t.finish('web');
    await passes(t, 1);
    expect(t.installs['shop-db'].status).toBe(
      CatalogInstallStatus.UNINSTALLING,
    );
  });

  it('stay when somebody started to use them after the confirmation', async () => {
    const t = setUp();
    await t.installer.uninstall('shop');
    await passes(t, 1);
    t.install('reports', ['reports']);
    t.apps.reports.env = [{ name: 'H', value: 'pg-svc' }];
    t.finish('web');
    await passes(t);
    expect(t.installs['shop-db'].status).toBe(CatalogInstallStatus.RUNNING);
    expect(t.installs.shop.status).toBe(CatalogInstallStatus.UNINSTALLED);
  });

  it('stay when the person was not shown them', async () => {
    const t = setUp();
    const { operation } = await t.installer.uninstall('shop', 'u1', {
      services: [],
    });
    expect(operation.metadata).toMatchObject({
      attachedServices: [{ name: 'shop-db', heldBack: true }],
    });
    await passes(t, 1);
    expect(t.deployService.deleteApplication).toHaveBeenCalledWith(
      'web',
      undefined,
      { services: [] },
    );
    t.finish('web');
    await passes(t);
    expect(t.installs['shop-db'].status).toBe(CatalogInstallStatus.RUNNING);
    expect(t.installs.shop.status).toBe(CatalogInstallStatus.UNINSTALLED);
  });

  it('are asked of each component as they were confirmed', async () => {
    const t = setUp();
    await t.installer.uninstall('shop');
    await passes(t, 1);
    expect(t.deployService.deleteApplication).toHaveBeenCalledWith(
      'web',
      undefined,
      { services: ['shop-db'] },
    );
  });

  it('stay when they were not there at the confirmation', async () => {
    const t = setUp();
    const { operation } = await t.installer.uninstall('shop');
    t.install('later-db', ['later']);
    t.installs.shop.dependencyInstallIds.push('later-db');
    t.finish('web');
    await passes(t, 1);
    t.finish('pg');
    await passes(t);
    expect(t.installs['later-db'].status).toBe(CatalogInstallStatus.RUNNING);
    expect(t.installs.shop.status).toBe(CatalogInstallStatus.UNINSTALLED);
    expect(t.operations[operation.id].metadata.servicesLeft).toEqual([
      expect.stringContaining('later-db'),
    ]);
  });
});

describe('an uninstall an earlier version was asked for and never finished', () => {
  const setUp = () => {
    const t = harness();
    t.install('shop', ['web'], ['shop-db']);
    t.install('shop-db', ['pg']);
    t.operations['op-old'] = {
      id: 'op-old',
      operationType: 'uninstall_catalog_app',
      status: OperationStatus.IN_PROGRESS,
      metadata: { installId: 'shop' },
      createdAt: longAgo,
      updatedAt: longAgo,
    };
    Object.assign(t.installs.shop, {
      status: CatalogInstallStatus.UNINSTALLING,
      operationId: 'op-old',
    });
    return t;
  };

  it('is closed with a reason, not started again', async () => {
    const t = setUp();
    await t.processor['uninstalls'].resumeAll();
    expect(t.jobs).toEqual([]);
    expect(t.operations['op-old'].status).toBe(OperationStatus.FAILED);
    expect(t.installs.shop.errorMessage).toMatch(/earlier version/);
    expect(t.installs['shop-db'].status).toBe(CatalogInstallStatus.RUNNING);
  });

  it('starts over when a person asks again', async () => {
    const t = setUp();
    const [a, b] = await Promise.all([
      t.installer.uninstall('shop'),
      t.installer.uninstall('shop'),
    ]);
    expect(a.operation.id).not.toBe('op-old');
    expect(b.operation.id).toBe(a.operation.id);
    expect(a.operation.metadata).toMatchObject({
      resumes: true,
      attachedServices: [{ name: 'shop-db' }],
    });
    expect(t.jobs).toHaveLength(1);
  });
});

describe('an uninstall during an update of Flui', () => {
  it('is queued under a name the earlier version does not take', async () => {
    const t = harness();
    t.install('shop', ['web']);
    await t.installer.uninstall('shop');
    expect(t.jobs[0].name).not.toBe('uninstall-catalog-app');
    await t.runNext();
    expect(t.jobs[0].name).not.toBe('uninstall-catalog-app');
  });

  it('finishes one the earlier version had queued', async () => {
    const t = harness();
    t.install('shop', []);
    t.operations.old = { id: 'old', metadata: {} };
    t.installs.shop.status = CatalogInstallStatus.UNINSTALLING;
    await t.processor.handleEarlierUninstall({
      data: { installId: 'shop', operationId: 'old' },
    });
    expect(t.operations.old.status).toBe(OperationStatus.COMPLETED);
  });
});

describe('the periodic check on open uninstalls', () => {
  it('goes on with one this version started', async () => {
    const t = harness();
    t.install('shop', ['web']);
    const { operation } = await t.installer.uninstall('shop');
    t.jobs.length = 0;
    t.operations[operation.id].updatedAt = longAgo;
    await t.processor['uninstalls'].resumeAll();
    expect(t.jobs).toHaveLength(1);
  });
});
