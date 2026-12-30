jest.mock('@kubernetes/client-node', () => ({ dumpYaml: jest.fn() }));
jest.mock('jose', () => ({}));

import { KopiaVolumeEngineService } from '../../applications/services/kopia-volume-engine.service';
import { VolumeBackupLookupService } from '../../applications/services/volume-backup-lookup.service';
import { VolumeBackupsService } from '../../applications/services/volume-backups.service';
import { DbBackupService } from '../../database-console/services/db-backup.service';
import { withRcloneS3Secret } from '../../providers/services/rclone-s3-secret.util';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { BackupPoliciesService } from './backup-policies.service';
import { PostgresDumpService } from './logical-dump.service';
import { MariadbPitrService } from './mariadb-pitr.service';
import { PgBackrestHaService } from './pgbackrest-ha.service';
import { PgBackrestService } from './pgbackrest.service';
import { PreDeployBackupService } from './pre-deploy-backup.service';

const NAMESPACE = 'i-shop-ab12cd';
const APP = {
  id: 'app-1',
  name: 'api',
  slug: 'api-ab12cd',
  clusterId: 'c1',
  k8sNamespace: NAMESPACE,
  stackInstanceId: 'inst-1',
};
const DESTINATION = {
  id: 'd1',
  accessKeyEncrypted: 'enc',
  secretKeyEncrypted: 'enc',
};
const REFUSED = { response: { code: 'IN_TEMPORARY_INSTANCE' } };
const NOT_READY = {
  response: { code: 'STACK_INSTANCE_REAL_DATA_NOT_READY' },
};
/** A permanent copy, whose stack is only there for who asks for it. */
const FILLED = {
  ...APP,
  stackInstanceId: null,
  stack: { cloning: { realData: { by: 'u' } } },
};

function bare(type: { prototype: object }, fields: Record<string, unknown>) {
  return Object.assign(Object.create(type.prototype), {
    logger: { log: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    ...fields,
  });
}

const withStack = (row: typeof APP | typeof FILLED) => ({
  findById: async () => ({ ...row, stack: undefined }),
  findWithStack: async () => ({ ...row }),
});

describe('an application of a temporary instance has no backups', () => {
  const app = { findOne: async () => ({ ...APP }), update: jest.fn() };

  it('refuses a policy naming it, before the database is touched', async () => {
    const engines = { chooseFor: jest.fn() };
    const repo = {
      create: jest.fn(),
      save: jest.fn(),
      findDbPolicyForApp: async () => null,
    };
    const service = new BackupPoliciesService(
      repo as never,
      { assertOffProvider: jest.fn() } as never,
      {} as never,
      engines as never,
      undefined,
      { find: async () => [{ ...APP }] } as never,
    );
    const dto = {
      engineClass: BackupEngineClass.VOLUME_COPY,
      scopeSelector: { applicationIds: [APP.id] },
      destinations: [],
    };

    await expect(service.create('u', dto as never)).rejects.toMatchObject(
      REFUSED,
    );
    await expect(
      service.enableDatabase('u', dto as never, DESTINATION as never),
    ).rejects.toMatchObject(REFUSED);
    expect(engines.chooseFor).not.toHaveBeenCalled();
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('refuses a policy for a permanent copy that is still being filled, and takes one once it is done', async () => {
    const repo = { create: jest.fn((x) => x), save: jest.fn(async (x) => x) };
    const cloning = { realData: { by: 'u' } };
    const row = { ...APP, stackInstanceId: null, stack: { cloning } };
    const apps = {
      find: jest.fn(async (q: { relations?: object }) =>
        q.relations ? [row] : [{ ...row, stack: undefined }],
      ),
    };
    const service = new BackupPoliciesService(
      repo as never,
      { assertOffProvider: jest.fn() } as never,
      {} as never,
      {} as never,
      undefined,
      apps as never,
    );
    const ask = () =>
      service.create('u', {
        engineClass: BackupEngineClass.VOLUME_COPY,
        scopeSelector: { applicationIds: [APP.id] },
        destinations: [],
      } as never);
    await expect(ask()).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_REAL_DATA_NOT_READY' },
    });
    expect(repo.save).not.toHaveBeenCalled();
    row.stack = { cloning: null };
    await expect(ask()).rejects.not.toMatchObject({
      response: { code: 'STACK_INSTANCE_REAL_DATA_NOT_READY' },
    });
  });

  it('refuses a backup before each deploy, and lets it be turned off', async () => {
    const service = bare(PreDeployBackupService, {
      apps: app,
      describe: async () => ({ enabled: false }),
    });
    await expect(
      service.setOption(APP.id, { enabled: true }),
    ).rejects.toMatchObject(REFUSED);
    await expect(
      service.run({ applicationId: APP.id, deployId: 'd' }),
    ).rejects.toMatchObject(REFUSED);
    await expect(
      service.setOption(APP.id, { enabled: false }),
    ).resolves.toEqual({ enabled: false });
  });

  it('refuses it for a permanent copy that is still being filled', async () => {
    const service = bare(PreDeployBackupService, {
      apps: {
        findOne: async (q: { relations?: object }) =>
          q.relations ? { ...FILLED } : { ...FILLED, stack: undefined },
      },
    });
    await expect(
      service.setOption(APP.id, { enabled: true }),
    ).rejects.toMatchObject(NOT_READY);
    await expect(
      service.run({ applicationId: APP.id, deployId: 'd' }),
    ).rejects.toMatchObject(NOT_READY);
  });

  it('refuses a copy of its volume, at once and from the queue', async () => {
    const request = { applicationId: APP.id, destinationId: 'd1' };
    for (const [row, refusal] of [
      [APP, REFUSED],
      [FILLED, NOT_READY],
    ] as const) {
      const service = bare(VolumeBackupsService, {
        applicationsRepository: withStack(row),
        clusterRepository: {
          findOne: async () => ({ id: 'c1', kubeconfigEncrypted: 'kc' }),
        },
        volumeExportFactory: { getOrFail: () => ({}) },
        encryptionService: { decrypt: () => 'kc' },
        queue: { add: jest.fn() },
      });
      await expect(service.startForApp(request)).rejects.toMatchObject(refusal);
      await expect(service.createForApp(request)).rejects.toMatchObject(
        refusal,
      );
      expect(service.queue.add).not.toHaveBeenCalled();
    }
  });

  it('refuses to be filled from the backup of another application', async () => {
    for (const [row, refusal] of [
      [APP, REFUSED],
      [FILLED, NOT_READY],
    ] as const) {
      const service = bare(VolumeBackupLookupService, {
        applications: withStack(row),
        access: { assertCan: jest.fn() },
      });
      await expect(
        service.targetContext('other', APP.id, { userId: 'u' }),
      ).rejects.toMatchObject(refusal);
    }
  });
});

describe('the keys of a backup destination never reach an instance', () => {
  const k8s = {
    applyManifest: jest.fn(),
    serverSideApply: jest.fn(),
    execInPod: jest.fn(async () => ''),
    deleteResource: jest.fn(),
  };
  const target = {
    kubeconfig: 'kc',
    namespace: NAMESPACE,
    appId: APP.id,
    container: 'db',
    labelSelector: 'x',
  };

  beforeEach(() => jest.clearAllMocks());

  const engine = (type: { prototype: object }, extra: object = {}) =>
    bare(type, {
      k8s,
      encryption: { decrypt: () => 'KEY' },
      destinations: { passphraseFor: async () => 'pass' },
      resolveTarget: async () => target,
      ...extra,
    });

  const writers: [string, () => Promise<unknown>][] = [
    [
      'the log shipping of a PostgreSQL database',
      () => engine(PgBackrestService).enable(APP.id, DESTINATION),
    ],
    [
      'the log shipping of a highly available PostgreSQL database',
      () =>
        engine(PgBackrestHaService, {
          target: async () => ({ ...target, ha: { cluster: 'x' } }),
          plugin: { ensureInstalled: jest.fn() },
        }).enable(APP.id, DESTINATION),
    ],
    [
      'the log shipping of a MariaDB database',
      () =>
        engine(MariadbPitrService).writeShipperConfig(
          APP.id,
          target,
          DESTINATION,
        ),
    ],
    [
      'a scheduled dump',
      () =>
        engine(PostgresDumpService).runJob(target, DESTINATION, {
          kind: 'dump',
          script: '',
          remote: 'r',
        }),
    ],
    [
      'a copy or a restore of a volume',
      () =>
        engine(KopiaVolumeEngineService).runJob({
          kubeconfig: 'kc',
          namespace: NAMESPACE,
          jobName: 'j',
          labels: {},
          credentials: {},
          manifest: {},
          deadlineSeconds: 1,
        }),
    ],
    [
      'a volume export, its restore or its removal',
      () =>
        withRcloneS3Secret(
          k8s as never,
          { warn: jest.fn() },
          'kc',
          { jobName: 'j', namespace: NAMESPACE, labels: {}, s3: {} as never },
          async () => undefined,
        ),
    ],
    [
      'a dump sent to a destination from the database console',
      () =>
        bare(DbBackupService, {
          info: async () => ({ supported: true, engine: 'postgres' }),
          resolver: { resolve: async () => ({ target }) },
          destinations: { findById: jest.fn() },
        }).dumpToDestination({ dbInstallId: 'x' }, 'd1'),
    ],
  ];

  it.each(writers)('%s', async (_what, write) => {
    await expect(write()).rejects.toMatchObject(REFUSED);
    expect(k8s.applyManifest).not.toHaveBeenCalled();
    expect(k8s.serverSideApply).not.toHaveBeenCalled();
    expect(k8s.execInPod).not.toHaveBeenCalled();
  });
});
