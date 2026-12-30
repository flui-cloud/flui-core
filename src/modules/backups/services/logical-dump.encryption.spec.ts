jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import {
  MariadbDumpService,
  PostgresDumpService,
} from './logical-dump.service';
import { DumpFamily, dumpScript } from './logical-dump.util';
import { fetchScript, loadFetches } from './logical-load.util';
import {
  RCLONE_CRYPT_CIPHER,
  deriveCryptPasswords,
} from '../utils/rclone-crypt.util';

const PASSPHRASE = 'destination-passphrase-for-tests';

function make(opts: { stored?: string[]; logs?: string; image?: string } = {}) {
  const service = Object.create(
    PostgresDumpService.prototype,
  ) as PostgresDumpService;
  const applied: any[] = [];
  const r = service as any;
  r.logger = { log: jest.fn(), warn: jest.fn() };
  r.engine = 'postgres-dump';
  r.catalogSlug = 'postgresql';
  r.family = DumpFamily.POSTGRES;
  r.sizes = new Map();
  r.lastBackup = new Map();
  r.encryption = { decrypt: (v: string) => `plain-${v}` };
  r.appRepo = {
    findOne: async () => ({
      id: 'app-1',
      clusterId: 'cl-1',
      k8sNamespace: 'ns',
      slug: 'pg',
    }),
  };
  r.clusterRepo = { findOne: async () => ({ kubeconfigEncrypted: 'kc' }) };
  r.k8s = {
    listResourcesByLabel: async (_kc: string, kind: string) =>
      kind === 'Pod'
        ? [
            {
              status: { phase: 'Running', podIP: '10.0.0.1' },
              metadata: { name: 'pod-1' },
              spec: {
                containers: [
                  { name: 'pg', image: opts.image ?? 'postgres:16' },
                ],
              },
            },
          ]
        : [],
    applyManifest: jest.fn(async (_kc: string, m: string) => {
      applied.push(JSON.parse(m));
    }),
    getResource: async () => ({ status: { succeeded: 1 } }),
    getPodLogs: async () => opts.logs ?? 'FLUI_DUMP_BYTES=42',
    deleteResource: jest.fn(async () => undefined),
  };
  const dest = {
    id: 'dest-1',
    name: 'scaleway',
    bucket: 'b',
    pathPrefix: 'pre',
    endpoint: 'https://s3',
    region: 'fr-par',
    provider: 'generic_s3',
    accessKeyEncrypted: 'AK',
    secretKeyEncrypted: 'SK',
  };
  r.policyRepo = {
    findDbPolicyForApp: async () => ({
      destinations: [{ role: 'primary', destinationId: 'dest-1' }],
    }),
  };
  r.destRepo = { findById: async () => dest };
  r.destinations = {
    passphraseFor: jest.fn(async () => PASSPHRASE),
    decryptPassphrase: () => PASSPHRASE,
    toCredentials: () => ({ bucket: 'b', pathPrefix: 'pre' }),
  };
  r.storage = {
    forProvider: () => ({
      listObjects: async () => ({ keys: opts.stored ?? [], hasMore: false }),
    }),
  };
  r.retirement = { afterEncryptedDatabaseBackup: jest.fn(async () => ({})) };
  return { service, applied, dest };
}

const secretOf = (applied: any[]) =>
  applied.find((m) => m.kind === 'Secret').stringData;
const jobOf = (applied: any[]) => applied.find((m) => m.kind === 'Job');

describe('logical dumps through rclone crypt', () => {
  const keys = deriveCryptPasswords(PASSPHRASE);

  it('configures crypt in both scripts, each with the rclone it has', () => {
    for (const [script, rclone] of [
      [dumpScript(DumpFamily.POSTGRES), '/flui/rclone'],
      [fetchScript(loadFetches(DumpFamily.MARIADB, false)), 'rclone'],
    ]) {
      expect(script).toContain('RCLONE_CONFIG_FLUI_CRYPT_TYPE=crypt');
      expect(script).toContain(`| ${rclone} obscure -`);
    }
  });

  it('writes a new dump through flui_crypt, keyed from the destination', async () => {
    const { service, applied } = make();

    const label = await service.baseBackup('app-1');

    const secret = secretOf(applied);
    expect(secret.FLUI_REMOTE).toBe(
      `flui_crypt:b/pre/dumps/app-1/${label}/dump.pgdump`,
    );
    expect(secret.FLUI_CRYPT_PASSWORD).toBe(keys.password);
    expect(secret.FLUI_CRYPT_PASSWORD2).toBe(keys.password2);

    const job = JSON.stringify(jobOf(applied));
    for (const literal of [
      keys.password,
      keys.password2,
      PASSPHRASE,
      'plain-SK',
    ]) {
      expect(job).not.toContain(literal);
    }
    expect(job).toContain('"secretRef"');

    const facts = await service.describeForArtifact('app-1');
    expect(facts.repository).toEqual({
      objectKeyPrefix: 'dumps/app-1/',
      cipher: RCLONE_CRYPT_CIPHER,
    });
  });

  it('records how a backup of FerretDB is written, whatever becomes of its log', async () => {
    const image = 'ghcr.io/flui-cloud/postgres-documentdb:17@sha256:abc';
    const lost = make({ image, logs: '' });
    await lost.service.baseBackup('app-1');
    const facts = await lost.service.describeForArtifact('app-1');
    expect(facts.format).toBe('documents');
    expect(facts.contents).toBeUndefined();
    const other = make({ logs: '' });
    await other.service.baseBackup('app-1');
    expect(await other.service.describeForArtifact('app-1')).not.toHaveProperty(
      'format',
    );
  });

  it('tells the load of FerretDB which backup it is, and no other', async () => {
    const jobFor = async (image?: string) => {
      const stored = ['pre/dumps/app-1/L1/dump.pgdump.bin'];
      const { service, applied, dest } = make({ image, stored });
      await service.loadIntoRestored('app-1', {
        sourceAppId: 'app-1',
        engineRef: 'L1',
        destination: dest as never,
      });
      return JSON.stringify(jobOf(applied));
    };
    expect(
      await jobFor('ghcr.io/flui-cloud/postgres-documentdb:17@sha256:abc'),
    ).toContain('{"name":"FLUI_DUMP_REF","value":"L1"}');
    expect(await jobFor()).not.toContain('FLUI_DUMP_REF');
  });

  it('writes down the documents of FerretDB, and nothing else of any other', async () => {
    const written = async (image?: string) => {
      const { service, applied } = make({ image });
      await service.baseBackup('app-1');
      return JSON.stringify(jobOf(applied));
    };
    const documents = await written(
      'ghcr.io/flui-cloud/postgres-documentdb:17@sha256:abc',
    );
    expect(documents).toContain('flui: documents');
    expect(documents).not.toContain('pg_dump');
    const other = await written();
    expect(other).toContain('pg_dump');
    expect(other).not.toContain('flui: documents');
  });

  it('loads an encrypted dump through flui_crypt', async () => {
    const { service, applied, dest } = make({
      stored: ['pre/dumps/app-src/L1/dump.pgdump.bin'],
    });

    await service.loadIntoRestored('app-1', {
      sourceAppId: 'app-src',
      engineRef: 'L1',
      destination: dest as never,
    });

    const secret = secretOf(applied);
    expect(secret.FLUI_REMOTE).toBe(
      'flui_crypt:b/pre/dumps/app-src/L1/dump.pgdump',
    );
    expect(secret.FLUI_CRYPT_PASSWORD).toBe(keys.password);
    // Twice what a load had when a dump was read once.
    const job = applied.find((o: any) => o.kind === 'Job') as any;
    expect(job.spec.activeDeadlineSeconds).toBe(4 * 60 * 60);
  });

  it('loads a dump taken before encryption as it is, with no key', async () => {
    const { service, applied, dest } = make({
      stored: ['pre/dumps/app-src/L0/dump.pgdump'],
    });

    await service.loadIntoRestored('app-1', {
      sourceAppId: 'app-src',
      engineRef: 'L0',
      destination: dest as never,
    });

    const secret = secretOf(applied);
    expect(secret.FLUI_REMOTE).toBe('flui:b/pre/dumps/app-src/L0/dump.pgdump');
    expect(secret.FLUI_CRYPT_PASSWORD).toBeUndefined();
  });

  it.each([
    ['17.2', '16.4'],
    ['16.4', '17.2'],
    [undefined, '16.4'],
    ['17.2', ''],
  ])(
    'a dump from version %s is tried in a server running "%s"',
    async (engineVersion, running) => {
      const { service, applied, dest } = make({
        stored: ['pre/dumps/app-src/L1/dump.pgdump.bin'],
      });
      (service as any).k8s.execInPod = async () => running;
      await service.loadIntoRestored('app-1', {
        sourceAppId: 'app-src',
        engineRef: 'L1',
        engineVersion,
        destination: dest as never,
      });
      expect(applied.length).toBeGreaterThan(0);
    },
  );

  it('refuses a dump that is no longer in the bucket', async () => {
    const { service, applied, dest } = make({ stored: [] });

    await expect(
      service.loadIntoRestored('app-1', {
        sourceAppId: 'app-src',
        engineRef: 'L0',
        destination: dest as never,
      }),
    ).rejects.toThrow(/no longer in the destination bucket/);
    expect(applied).toHaveLength(0);
  });

  it('names both spellings of a dump for retention to delete', () => {
    const { service } = make();
    expect(service.artifactObjectKeys('app-1', 'L1')).toEqual([
      'dumps/app-1/L1/dump.pgdump.bin',
      'dumps/app-1/L1/dump.pgdump',
      'dumps/app-1/L1/database.sql.bin',
      'dumps/app-1/L1/database.sql',
    ]);
  });

  it('names what is kept beside a dump of MariaDB too, so that it goes with it', () => {
    const mariadb: MariadbDumpService = Object.assign(
      Object.create(MariadbDumpService.prototype),
      { family: DumpFamily.MARIADB },
    );
    expect(mariadb.artifactObjectKeys('app-1', 'L1')).toEqual([
      'dumps/app-1/L1/dump.sql.gz.bin',
      'dumps/app-1/L1/dump.sql.gz',
      'dumps/app-1/L1/database.sql.bin',
      'dumps/app-1/L1/database.sql',
    ]);
  });

  describe('when the data is in a database other than the declared one', () => {
    const stored = [
      'pre/dumps/app-1/L1/dump.pgdump.bin',
      'pre/dumps/app-1/L1/database.sql.bin',
    ];
    const load = async (into: string) => {
      const { service, applied, dest } = make({ stored });
      await service.loadIntoRestored(into, {
        sourceAppId: 'app-1',
        engineRef: 'L1',
        destination: dest as never,
      });
      return secretOf(applied);
    };

    it('records which database was dumped and how many tables it held', async () => {
      const { service, applied } = make({
        logs: 'FLUI_DUMP_DATABASE=zitadel\nFLUI_DUMP_TABLES=144\nFLUI_DUMP_BYTES=42',
      });
      const label = await service.baseBackup('app-1');
      expect(secretOf(applied).FLUI_REMOTE_DATABASE).toBe(
        `flui_crypt:b/pre/dumps/app-1/${label}/database.sql`,
      );
      const facts = await service.describeForArtifact('app-1');
      expect(facts.identities.database).toBe('zitadel');
      expect(facts.contents).toEqual({ database: 'zitadel', tables: 144 });
    });

    it('records the databases a dump left out', async () => {
      const { service } = make({
        logs: 'FLUI_DUMP_DATABASE=postgres\nFLUI_DUMP_TABLES=3\nFLUI_DUMP_LEFT_OUT=a, b',
      });
      await service.baseBackup('app-1');
      const facts = await service.describeForArtifact('app-1');
      expect(facts.contents).toEqual({
        database: 'postgres',
        tables: 3,
        leftOut: ['a', 'b'],
      });
    });

    it('rebuilds that database when the same application comes back', async () => {
      expect((await load('app-1')).FLUI_REMOTE_DATABASE).toBe(
        'flui_crypt:b/pre/dumps/app-1/L1/database.sql',
      );
    });

    it('gives whoever stores a last backup a place for its roles too', async () => {
      const { service, dest } = make();
      const writer = await service.dumpWriter({
        sourceAppId: 'app-1',
        engineRef: 'L1',
        destination: dest as never,
      });
      expect(writer).toMatchObject({
        FLUI_REMOTE: 'flui_crypt:b/pre/dumps/app-1/L1/dump.pgdump',
        FLUI_REMOTE_DATABASE: 'flui_crypt:b/pre/dumps/app-1/L1/database.sql',
      });
    });

    it("loads into a new install's own database, whose user has to read it", async () => {
      expect((await load('app-2')).FLUI_REMOTE_DATABASE).toBeUndefined();
    });
  });

  it('retires plaintext only after an encrypted dump', async () => {
    const { service } = make();
    const retirement = (service as any).retirement;

    await service.retirePlaintext('app-1', {
      id: 'a-plain',
      manifestSummary: { repository: { cipher: 'none' } },
    } as never);
    expect(retirement.afterEncryptedDatabaseBackup).not.toHaveBeenCalled();

    await service.retirePlaintext('app-1', {
      id: 'a-enc',
      manifestSummary: { repository: { cipher: RCLONE_CRYPT_CIPHER } },
    } as never);
    expect(retirement.afterEncryptedDatabaseBackup).toHaveBeenCalledWith({
      appId: 'app-1',
      engine: 'postgres-dump',
      enginePrefix: 'dumps/app-1/',
      destinationId: 'dest-1',
      encryptedArtifactId: 'a-enc',
    });
  });
});
