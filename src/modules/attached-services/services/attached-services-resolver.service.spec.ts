jest.mock('@kubernetes/client-node', () => ({}));

import { BadRequestException } from '@nestjs/common';
import { AttachedServicesResolverService } from './attached-services-resolver.service';
import { AttachedServiceStatus } from '../entities/application-service.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { CatalogAppType } from '../../catalog/enums/catalog-app-type.enum';
import { noWorkerMessage } from '../../applications/utils/no-worker.util';
import { CONNECTION_URL_KEY } from '../connection-url.core';

/**
 * The four questions that decide whether this is a feature or a way to leave a
 * 10Gi volume behind on every push: does it install when nothing is there, does
 * it reuse what is, does it stay quiet on a redeploy, and does it refuse to go
 * on when the block never comes up.
 */
describe('AttachedServicesResolverService', () => {
  const CLUSTER = 'cluster-1';
  const APP = 'app-1';

  const postgresDefinition = {
    id: 'def-postgres',
    slug: 'postgresql',
    appType: CatalogAppType.BUILDING_BLOCK,
    manifest: {
      spec: {
        engine: 'postgres',
        ports: [{ internal: 5432 }],
        env: [
          {
            name: 'POSTGRES_PASSWORD',
            valueFrom: { generate: { length: 24 } },
          },
          { name: 'POSTGRES_USER', value: 'flui' },
        ],
      },
    },
  };

  function makeHarness(opts?: {
    installStatuses?: CatalogInstallStatus[];
    existingRow?: Record<string, any>;
    users?: string[];
    unsure?: string[];
    detachedBeforeInstall?: boolean;
    app?: object;
    /** What the installer finds already in the place of the service. */
    standing?: Record<string, any>;
    errorMessage?: string;
    /** What the first install of an existing row looks like. */
    before?: Record<string, any>;
    /** The applications that install made. */
    made?: Record<string, any>[];
    /** The servers of the cluster besides the one of Flui. */
    workers?: object[];
  }) {
    const statuses = [
      ...(opts?.installStatuses ?? [CatalogInstallStatus.RUNNING]),
    ];

    const row: Record<string, any> = opts?.existingRow ?? {
      id: 'row-1',
      applicationId: APP,
      name: 'db',
      block: 'postgresql',
      status: AttachedServiceStatus.PENDING,
      statusReason: null,
      catalogInstallId: null,
      bbApplicationId: null,
      envSpec: [],
      resources: null,
      desiredHash: '',
      appliedHash: null,
    };

    const installs = new Map<string, any>();
    if (row.catalogInstallId) {
      installs.set(row.catalogInstallId, {
        id: row.catalogInstallId,
        clusterId: CLUSTER,
        status: CatalogInstallStatus.RUNNING,
        applicationIds: ['bb-app-1'],
        catalogAppDefinitionId: 'def-postgres',
        ...opts?.before,
      });
    }

    const installBuildingBlock = jest.fn(async () => {
      if (opts?.standing) {
        installs.set(opts.standing.id, opts.standing);
        return { install: opts.standing, operation: null, reused: true };
      }
      const install = {
        id: 'install-new',
        clusterId: CLUSTER,
        status: statuses[0],
        applicationIds: ['bb-app-1'],
        catalogAppDefinitionId: 'def-postgres',
        errorMessage: opts?.errorMessage ?? null,
      };
      installs.set(install.id, install);
      return { install, operation: { id: 'op-1' }, reused: false };
    });

    let poll = 0;
    const installRepo = {
      findById: jest.fn(async (id: string) => {
        const install = installs.get(id);
        if (!install) return null;
        if (id === 'install-new' && statuses.length) {
          install.status = statuses[Math.min(poll, statuses.length - 1)];
          poll += 1;
        }
        return install;
      }),
    };

    const rows = {
      listByApplication: jest.fn(async () => [row]),
      upsertDesired: jest.fn(async (_appId: string, desired: any) => {
        row.block = desired.block;
        row.envSpec = desired.envSpec;
        row.resources = desired.resources;
        return row;
      }),
      acquireLock: jest.fn(async () => 'token-1'),
      releaseLock: jest.fn(async () => undefined),
      markReady: jest.fn(async (_id: string, patch: any) => {
        Object.assign(row, patch, { status: AttachedServiceStatus.READY });
      }),
      markFailed: jest.fn(async (_id: string, reason: string) => {
        row.status = AttachedServiceStatus.FAILED;
        row.statusReason = reason;
      }),
      markDetached: jest.fn(async () => undefined),
      retire: jest.fn(async () => undefined),
      recordInstall: jest.fn(async (_id: string, installId: string) => {
        if (opts?.detachedBeforeInstall) return false;
        row.catalogInstallId = installId;
        return true;
      }),
      takeOverInstall: jest.fn(async (_id: string, installId: string) => {
        if (opts?.detachedBeforeInstall) return false;
        row.catalogInstallId = installId;
        return true;
      }),
    };

    const blockApp = {
      id: 'bb-app-1',
      slug: 'flui-postgres-a1b2',
      k8sNamespace: 'user-x',
      port: 5432,
      env: [{ name: 'POSTGRES_USER', value: 'flui' }],
      labels: {},
    };

    const applicationsRepo = {
      findById: jest.fn(async (id: string) =>
        id === 'bb-app-1'
          ? blockApp
          : {
              id: APP,
              userId: 'u1',
              projectId: 'team-project',
              ...opts?.app,
            },
      ),
      update: jest.fn(async () => undefined),
      isBeingDeleted: jest.fn(async () => false),
      findByIdsLite: jest.fn(async () => []),
      findByCatalogInstall: jest.fn(async () => opts?.made ?? []),
    };
    const uninstall = jest.fn();
    const blockUsage = {
      usageOf: jest.fn(async () => ({
        users: opts?.users ?? [],
        unsure: opts?.unsure ?? [],
      })),
      dependenciesOf: jest.fn(async () => []),
    };

    const definitionRepo = {
      findActiveBySlug: jest.fn(async (slug: string) =>
        slug === 'postgresql' ? postgresDefinition : null,
      ),
      findById: jest.fn(async () => postgresDefinition),
    };

    const blockConnectionUrl = {
      ensureOnExisting: jest.fn(async () => CONNECTION_URL_KEY),
    };

    const users = { findOne: jest.fn(async () => ({ email: 'a@b.c' })) };

    const service = new AttachedServicesResolverService(
      rows as any,
      applicationsRepo as any,
      { installBuildingBlock, uninstall } as any,
      installRepo as any,
      definitionRepo as any,
      blockConnectionUrl as any,
      users as any,
      blockUsage as any,
      { find: jest.fn(async () => opts?.workers ?? []) } as any,
    );

    return {
      uninstall,
      blockUsage,
      service,
      rows,
      row,
      installBuildingBlock,
      installRepo,
      applicationsRepo,
      blockConnectionUrl,
    };
  }

  const dbService = {
    name: 'db',
    block: 'postgresql',
    env: [
      { name: 'DATABASE_URL', fromService: 'url' as const },
      { name: 'DB_HOST', fromService: 'host' as const },
    ],
  };

  const ctx = {
    applicationId: APP,
    clusterId: CLUSTER,
    userId: 'u1',
    userEmail: 'a@b.c',
    waitTimeoutMs: 200,
    pollIntervalMs: 1,
  };

  it('installs the block in the temporary instance its application is part of', async () => {
    const h = makeHarness({
      app: { stackInstanceId: 'i1', componentName: 'api' },
    });

    await h.service.reconcile({ ...ctx, services: [dbService] });

    expect(h.installBuildingBlock).toHaveBeenCalledWith(
      'postgresql',
      CLUSTER,
      'u1',
      'a@b.c',
      { stackInstanceId: 'i1', componentName: 'api-db' },
      undefined,
      undefined,
    );
  });

  describe('in a temporary instance', () => {
    const app = { stackInstanceId: 'i1', componentName: 'api' };
    const standing = {
      id: 'install-standing',
      clusterId: CLUSTER,
      status: CatalogInstallStatus.RUNNING,
      applicationIds: ['bb-app-1'],
      catalogAppDefinitionId: 'def-postgres',
    };

    it('takes over the block an earlier declaration of the service left running', async () => {
      const h = makeHarness({ app, standing });
      await h.service.reconcile({ ...ctx, services: [dbService] });
      expect(h.rows.takeOverInstall).toHaveBeenCalledWith(
        'row-1',
        'install-standing',
      );
      expect(h.rows.recordInstall).not.toHaveBeenCalled();
      expect(h.row.status).toBe(AttachedServiceStatus.READY);
    });

    it('does not remove a block it only found when the application is going', async () => {
      const h = makeHarness({ app, standing, detachedBeforeInstall: true });
      await expect(
        h.service.reconcile({ ...ctx, services: [dbService] }),
      ).rejects.toThrow('being deleted');
      expect(h.uninstall).not.toHaveBeenCalled();
    });
  });

  it('installs the block when the application owns none, and wires its env', async () => {
    const h = makeHarness();

    const result = await h.service.reconcile({ ...ctx, services: [dbService] });

    expect(h.installBuildingBlock).toHaveBeenCalledTimes(1);
    // In the application's project, never the caller's: Secrets only
    // resolve inside one namespace.
    expect(h.installBuildingBlock).toHaveBeenCalledWith(
      'postgresql',
      CLUSTER,
      'u1',
      'a@b.c',
      'team-project',
      undefined,
      undefined,
    );
    expect(result.env).toEqual([
      {
        name: 'DATABASE_URL',
        value: '',
        secret: true,
        externalSecretRef: {
          secretName: 'flui-postgres-a1b2-secret',
          key: CONNECTION_URL_KEY,
        },
      },
      {
        name: 'DB_HOST',
        value: 'flui-postgres-a1b2-svc.user-x.svc.cluster.local',
        secret: false,
      },
    ]);
    expect(result.attachments).toEqual([
      expect.objectContaining({
        name: 'db',
        block: 'postgresql',
        status: AttachedServiceStatus.READY,
        catalogInstallId: 'install-new',
        bbApplicationId: 'bb-app-1',
      }),
    ]);
    expect(h.rows.markReady).toHaveBeenCalled();
  });

  it('reuses the instance the row already points at', async () => {
    const h = makeHarness({
      existingRow: {
        id: 'row-1',
        applicationId: APP,
        name: 'db',
        block: 'postgresql',
        status: AttachedServiceStatus.READY,
        statusReason: null,
        catalogInstallId: 'install-existing',
        bbApplicationId: 'bb-app-1',
        envSpec: dbService.env,
        resources: null,
        desiredHash: 'h',
        appliedHash: 'h',
      },
    });

    const result = await h.service.reconcile({ ...ctx, services: [dbService] });

    expect(h.installBuildingBlock).not.toHaveBeenCalled();
    expect(result.attachments[0].catalogInstallId).toBe('install-existing');
    expect(result.env).toHaveLength(2);
  });

  it('does not install a second block when the same manifest is deployed again', async () => {
    const h = makeHarness();

    await h.service.reconcile({ ...ctx, services: [dbService] });
    expect(h.installBuildingBlock).toHaveBeenCalledTimes(1);

    // Second push, same manifest: the row now points at the install made above.
    await h.service.reconcile({ ...ctx, services: [dbService] });
    expect(h.installBuildingBlock).toHaveBeenCalledTimes(1);
  });

  it('fails the deploy — and records why — when the block never reaches RUNNING', async () => {
    const h = makeHarness({
      installStatuses: [CatalogInstallStatus.PENDING],
    });

    await expect(
      h.service.reconcile({ ...ctx, services: [dbService] }),
    ).rejects.toThrow(
      new BadRequestException(
        'Service "db" is still starting. Deploy again in a few minutes: Flui goes on with this one and does not install another.',
      ),
    );

    expect(h.rows.markFailed).toHaveBeenCalledWith(
      'row-1',
      expect.stringContaining('is still starting'),
    );
    expect(h.rows.releaseLock).toHaveBeenCalledWith('row-1', 'token-1');
  });

  it('propagates a failed install instead of waiting out the timeout', async () => {
    const h = makeHarness({
      installStatuses: [CatalogInstallStatus.FAILED],
    });

    await expect(
      h.service.reconcile({ ...ctx, services: [dbService] }),
    ).rejects.toThrow(
      new BadRequestException(
        'Service "db" could not be installed. The log of Flui has the details.',
      ),
    );
  });

  describe('on a cluster whose only server runs Flui', () => {
    const refusal = `PostgreSQL did not start: ${noWorkerMessage('postgresql-ab12')}`;
    const failedRow = (more: object = {}) => ({
      id: 'row-1',
      applicationId: APP,
      name: 'db',
      block: 'postgresql',
      status: AttachedServiceStatus.FAILED,
      catalogInstallId: 'install-failed',
      bbApplicationId: null,
      envSpec: dbService.env,
      resources: null,
      ...more,
    });
    const failed = (more: object = {}) => ({
      status: CatalogInstallStatus.FAILED,
      errorMessage: refusal,
      ...more,
    });
    const neverReleased = { id: 'bb-old', status: 'failed' };

    it('says so by the name in the manifest, with the code of the refusal', async () => {
      const h = makeHarness({
        installStatuses: [CatalogInstallStatus.FAILED],
        errorMessage: refusal,
      });
      const error = await h.service
        .reconcile({ ...ctx, services: [dbService] })
        .catch((e) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.getResponse()).toMatchObject({
        code: 'NO_WORKER_FOR_DEDICATED_APP',
        effect: 'partly',
      });
      expect(error.message).toMatch(
        /^Service "db" keeps its data on one server/,
      );
      expect(error.message).not.toMatch(/install-new|node|ab12|control-plane/);
      expect(h.rows.markFailed).toHaveBeenCalledWith('row-1', error.message);
    });

    it('does not ask again for what is allowed already, when the other server is not up', async () => {
      const h = makeHarness({
        app: { allowMasterPlacement: true },
        workers: [{ metadata: {} }],
        installStatuses: [CatalogInstallStatus.FAILED],
        errorMessage: refusal,
      });
      const error = await h.service
        .reconcile({ ...ctx, services: [dbService] })
        .catch((e) => e);
      expect(error.message).toBe(
        'Service "db" keeps its data on one server, and the other server of this cluster is not ready. Deploy again once it is.',
      );
      expect(error.getResponse()).not.toHaveProperty('code');
    });

    it.each([
      [
        'PostgreSQL did not start: Timeout waiting for StatefulSet/pg to be ready after 600000ms',
        'It was not ready in time. Its log may say why.',
      ],
      [
        'PostgreSQL did not start: Timeout waiting for StatefulSet/pg to be ready after 10 minutes: postgres:18 was still downloading. Try again later.',
        'postgres:18 was still downloading. Try again later.',
      ],
      [
        'PostgreSQL did not start: connect ECONNREFUSED 10.0.0.7:6443',
        'It did not start. Its releases have the details.',
      ],
      [
        'connect ECONNREFUSED 10.0.0.7:6443',
        'The log of Flui has the details.',
      ],
    ])('says "%s" in words for people', async (errorMessage, said) => {
      const h = makeHarness({
        installStatuses: [CatalogInstallStatus.FAILED],
        errorMessage,
      });
      const error = await h.service
        .reconcile({ ...ctx, services: [dbService] })
        .catch((e) => e);
      expect(error.message).toBe(
        `Service "db" could not be installed. ${said}`,
      );
      expect(h.rows.markFailed).toHaveBeenCalledWith('row-1', error.message);
      expect(error.getResponse()).not.toHaveProperty('code');
    });

    it.each([
      ['its only server', [], true],
      ['its only server that stays', [{ metadata: { temporary: true } }], true],
      ['another server', [{ metadata: {} }], false],
    ])('allowed there, a cluster with %s', async (_what, workers, there) => {
      const h = makeHarness({ app: { allowMasterPlacement: true }, workers });
      await h.service.reconcile({ ...ctx, services: [dbService] });
      expect(h.installBuildingBlock).toHaveBeenCalledWith(
        'postgresql',
        CLUSTER,
        'u1',
        'a@b.c',
        'team-project',
        undefined,
        there,
      );
    });

    it.each([
      ['refused before it was placed', failed(), [neverReleased]],
      ['that made nothing', failed({ errorMessage: 'no template' }), []],
    ])('a retry removes the install %s', async (_what, before, made) => {
      const h = makeHarness({ existingRow: failedRow(), before, made });
      await h.service.reconcile({ ...ctx, services: [dbService] });
      expect(h.uninstall).toHaveBeenCalledTimes(1);
      expect(h.uninstall).toHaveBeenCalledWith('install-failed', 'u1', {
        services: [],
      });
      expect(h.installBuildingBlock).toHaveBeenCalledTimes(1);
      expect(h.row).toMatchObject({
        status: AttachedServiceStatus.READY,
        catalogInstallId: 'install-new',
      });
    });

    it.each([
      [
        'failed later than that',
        failed({ errorMessage: 'PostgreSQL did not start: timed out' }),
        [neverReleased],
      ],
      ['came up later', failed(), [{ id: 'bb-old', status: 'running' }]],
      [
        'was released once',
        failed(),
        [{ ...neverReleased, lastDeployedAt: new Date() }],
      ],
      [
        'was placed since, and may have run after its release timed out',
        failed(),
        [{ ...neverReleased, dedicatedNodeName: 'worker-1' }],
      ],
      [
        'is being released on a server added since',
        failed(),
        [
          {
            id: 'bb-old',
            status: 'provisioning',
            dedicatedNodeName: 'worker-1',
          },
        ],
      ],
      [
        'was let onto the server of Flui since',
        failed(),
        [{ ...neverReleased, allowMasterPlacement: true }],
      ],
      [
        'has dependencies of its own',
        failed({ dependencyInstallIds: ['kafka'] }),
        [],
      ],
    ])('a retry leaves the install that %s', async (_what, before, made) => {
      const h = makeHarness({ existingRow: failedRow(), before, made });
      await h.service.reconcile({ ...ctx, services: [dbService] });
      expect(h.uninstall).not.toHaveBeenCalled();
      expect(h.installBuildingBlock).toHaveBeenCalledTimes(1);
    });

    it('leaves the one of a temporary instance to the installer', async () => {
      const h = makeHarness({
        app: { stackInstanceId: 'i1', componentName: 'api' },
        existingRow: failedRow(),
        before: failed(),
        made: [neverReleased],
      });
      await h.service.reconcile({ ...ctx, services: [dbService] });
      expect(h.uninstall).not.toHaveBeenCalled();
    });
  });

  it('refuses to start when another deploy holds the row', async () => {
    const h = makeHarness();
    h.rows.acquireLock.mockResolvedValueOnce(null as any);

    await expect(
      h.service.reconcile({ ...ctx, services: [dbService] }),
    ).rejects.toThrow(/already being provisioned/);
    expect(h.installBuildingBlock).not.toHaveBeenCalled();
  });

  it('stamps the block with who attached it', async () => {
    const h = makeHarness();

    await h.service.reconcile({ ...ctx, services: [dbService] });

    expect(h.applicationsRepo.update).toHaveBeenCalledWith('bb-app-1', {
      labels: {
        'flui.cloud/attached-to': APP,
        'flui.cloud/attached-as': 'db',
      },
    });
  });

  it('leaves a FAILED row behind when the manifest is refused, so the deploy gate can see it', async () => {
    // The regression this guards: `validate` ran before any row was written, so a refusal threw
    // with nothing recorded. On the push path that is a 500 to the Action and no more — the image
    // is already registered, and the next Deploy press reaches `assertAttachedServicesReady`,
    // finds no row that is not READY because there is no row at all, and lets the application
    // through GREEN without the service its own manifest declares.
    const h = makeHarness();

    await expect(
      h.service.reconcile({
        ...ctx,
        services: [{ name: 'db', block: 'nope', env: [] }],
      }),
    ).rejects.toThrow(/no catalog block called "nope"/);

    expect(h.rows.upsertDesired).toHaveBeenCalledWith(APP, expect.anything());
    expect(h.rows.markFailed).toHaveBeenCalledWith(
      h.row.id,
      expect.stringMatching(/no catalog block/),
    );
  });

  describe('validate', () => {
    it('refuses a block that does not exist', async () => {
      const h = makeHarness();
      await expect(
        h.service.validate([{ name: 'db', block: 'nope', env: [] }]),
      ).rejects.toThrow(/no catalog block called "nope"/);
    });

    it('refuses the reserved name', async () => {
      const h = makeHarness();
      await expect(
        h.service.validate([{ name: 'app', block: 'postgresql', env: [] }]),
      ).rejects.toThrow(/reserved/);
    });

    it('refuses two services with one name', async () => {
      const h = makeHarness();
      await expect(
        h.service.validate([
          { name: 'db', block: 'postgresql', env: [] },
          { name: 'db', block: 'postgresql', env: [] },
        ]),
      ).rejects.toThrow(/two services are called "db"/);
    });

    it('refuses a fromBBEnv the block does not declare', async () => {
      const h = makeHarness();
      await expect(
        h.service.validate([
          {
            name: 'db',
            block: 'postgresql',
            env: [{ name: 'X', fromBBEnv: 'NOPE' }],
          },
        ]),
      ).rejects.toThrow(/not a variable "postgresql" declares/);
    });

    it('refuses url on a block with no engine, naming the alternative', async () => {
      const h = makeHarness();
      const noEngine = {
        ...postgresDefinition,
        manifest: {
          spec: { ...postgresDefinition.manifest.spec, engine: undefined },
        },
      };
      (h.service as any).definitionRepo.findActiveBySlug = jest.fn(
        async () => noEngine,
      );
      await expect(
        h.service.validate([
          {
            name: 'q',
            block: 'postgresql',
            env: [{ name: 'URL', fromService: 'url' }],
          },
        ]),
      ).rejects.toThrow(/fromService: host \/ port/);
    });
  });

  describe('collidingEnvNames', () => {
    it('names every key both lists declare', () => {
      const h = makeHarness();
      expect(
        h.service.collidingEnvNames([dbService], ['DB_HOST', 'PORT']),
      ).toEqual(['DB_HOST']);
    });
  });

  describe('when the application is deleted', () => {
    const owned = {
      id: 'row-1',
      applicationId: APP,
      name: 'db',
      block: 'postgresql',
      status: AttachedServiceStatus.READY,
      catalogInstallId: 'install-1',
      bbApplicationId: 'bb-app-1',
    };

    it('takes its database with it', async () => {
      const h = makeHarness({ existingRow: { ...owned } });
      const left = await h.service.detachAll(APP, ['install-1'], 'u1');
      expect(h.uninstall).toHaveBeenCalledWith('install-1', 'u1');
      expect(h.rows.markDetached).toHaveBeenCalledWith('row-1');
      expect(left).toEqual([]);
    });

    it('never removes a database another application uses', async () => {
      const h = makeHarness({
        existingRow: { ...owned },
        users: ['reports'],
      });
      const [kept] = await h.service.detachAll(APP, ['install-1']);
      expect(h.uninstall).not.toHaveBeenCalled();
      expect(h.rows.markDetached).toHaveBeenCalledWith('row-1');
      expect(kept.keptFor).toEqual(['reports']);
    });

    it('leaves one it cannot be sure about, and says why', async () => {
      const h = makeHarness({
        existingRow: { ...owned },
        unsure: ['a secret value of reports could not be read'],
      });
      const [left] = await h.service.detachAll(APP, ['install-1']);
      expect(h.uninstall).not.toHaveBeenCalled();
      expect(left.unsure).toHaveLength(1);
    });

    it('leaves one that was not part of what was confirmed', async () => {
      const h = makeHarness({ existingRow: { ...owned } });
      const [left] = await h.service.detachAll(APP, []);
      expect(h.uninstall).not.toHaveBeenCalled();
      expect(h.rows.markDetached).toHaveBeenCalledWith('row-1');
      expect(left.heldBack).toBe(true);
    });

    it('does not take one whose install is not on record for gone', async () => {
      const h = makeHarness({ existingRow: { ...owned } });
      h.installRepo.findById.mockResolvedValue(null);
      h.applicationsRepo.findByIdsLite.mockResolvedValue([
        { id: 'bb-app-1', name: 'pg' },
      ] as never);
      const [service] = await h.service.servicesRemovedWith(APP);
      expect(service.unsure).toHaveLength(1);
      h.applicationsRepo.findByIdsLite.mockResolvedValue([]);
      expect(await h.service.servicesRemovedWith(APP)).toEqual([]);
    });

    it('keeps the record when the removal could not be started', async () => {
      const h = makeHarness({ existingRow: { ...owned } });
      h.uninstall.mockRejectedValue(new Error('queue unavailable'));
      await expect(h.service.detachAll(APP, ['install-1'])).rejects.toThrow(
        'queue',
      );
      expect(h.rows.markDetached).not.toHaveBeenCalled();
    });

    it('also takes the databases of the catalog app it was the last part of', async () => {
      const h = makeHarness({ existingRow: { ...owned } });
      h.rows.listByApplication.mockResolvedValue([]);
      h.applicationsRepo.findById.mockResolvedValue({
        id: APP,
        metadata: { catalogInstallId: 'install-1' },
      } as never);
      h.blockUsage.dependenciesOf.mockResolvedValue([
        {
          name: 'Postgres',
          block: 'postgresql',
          catalogInstallId: 'dep-1',
          bbApplicationId: null,
          keptFor: [],
          unsure: [],
        },
      ] as never);
      h.installRepo.findById.mockResolvedValue({
        id: 'install-1',
        status: CatalogInstallStatus.RUNNING,
        applicationIds: [APP],
      });
      await h.service.detachAll(APP, ['dep-1'], 'u1');
      expect(h.uninstall).toHaveBeenCalledWith('dep-1', 'u1');
      expect(h.rows.markDetached).not.toHaveBeenCalled();
    });

    it('takes back the database a deploy was installing for it', async () => {
      const h = makeHarness({ detachedBeforeInstall: true });
      await expect(
        h.service.reconcile({ ...ctx, services: [dbService] }),
      ).rejects.toThrow(/being deleted/);
      expect(h.uninstall).toHaveBeenCalledWith('install-new', 'u1');
    });

    it('installs nothing for an application already going', async () => {
      const h = makeHarness();
      h.applicationsRepo.isBeingDeleted.mockResolvedValue(true);
      await expect(
        h.service.reconcile({ ...ctx, services: [dbService] }),
      ).rejects.toThrow(/being deleted/);
      expect(h.installBuildingBlock).not.toHaveBeenCalled();
    });
  });
});
