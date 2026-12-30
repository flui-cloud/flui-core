jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));
jest.mock('jose', () => ({}));

import { ContinuousBackupEngineRegistry } from '../backups/services/continuous-backup-engine.registry';
import { ContinuousBackupEngine } from '../backups/services/continuous-backup-engine.interface';
import {
  MariadbDumpService,
  PostgresDumpService,
} from '../backups/services/logical-dump.service';
import {
  DumpFamily,
  toolingProbe,
} from '../backups/services/logical-dump.util';
import { TOOLING_SCRIPT } from '../backups/services/mariadb-pitr-scripts.util';
import { SHIPPER_CONTAINER } from '../backups/services/mariadb-pitr.util';
import { MariadbPitrService } from '../backups/services/mariadb-pitr.service';
import { PgBackrestHaService } from '../backups/services/pgbackrest-ha.service';
import { PGBACKREST_PRESENT_SCRIPT } from '../backups/services/pgbackrest-config.util';
import { PgBackrestService } from '../backups/services/pgbackrest.service';
import { describeApp, DescribedApp } from './data-capabilities.core';

const POLICY_LABEL = 'flui.cloud/db-engine';
const changeLog = [
  { path: '/etc/mysql/conf.d/flui.cnf', content: 'log_bin = /x/binlog\n' },
] as never;
const shipper = (tag: string) =>
  ({
    sidecars: [
      {
        name: SHIPPER_CONTAINER,
        image: `ghcr.io/flui-cloud/mariadb-shipper:${tag}`,
      },
    ],
  }) as never;

/** What each image carries, as its own shell would answer. */
const TOOLS: Record<string, string[]> = {
  'flui-postgres': ['bash', 'psql', 'pg_dump', 'pg_restore', 'pgbackrest'],
  postgres: ['bash', 'psql', 'pg_dump', 'pg_restore'],
  mariadb: [
    'bash',
    'gzip',
    'mariadb-dump',
    'mariadb',
    'mariadb-backup',
    'mariadb-binlog',
  ],
  mysql: ['bash', 'gzip', 'mysqldump', 'mysql'],
  redis: [],
  mongo: ['bash', 'gzip'],
};

function shellOf(app: DescribedApp) {
  const image = /([^/:]+)(?::[^/]*)?$/.exec(app.imageRef!.split('@')[0])![1];
  const has = (tool: string) => TOOLS[image].includes(tool);
  return (script: string): string => {
    if (script === PGBACKREST_PRESENT_SCRIPT) {
      return has('pgbackrest') ? 'yes' : 'no';
    }
    if (script === TOOLING_SCRIPT) {
      const lacks = ['mariadb-backup', 'mariadb-binlog', 'mariadb'].find(
        (t) => !has(t),
      );
      return lacks ? `MISSING:${lacks}` : 'OK';
    }
    if (script.includes('@@log_bin'))
      return app.configFiles?.length ? '1' : '0';
    const family = Object.values(DumpFamily).find(
      (f) => toolingProbe(f) === script,
    );
    if (!family) throw new Error(`unexpected script: ${script}`);
    const lacks = family.requiredTools.find((t) => !t.split('|').some(has));
    return lacks ? `MISSING:${lacks}` : 'PROBED';
  };
}

/** The engine a new backup policy really picks for this application. */
async function chosenFor(
  app: DescribedApp,
): Promise<ContinuousBackupEngine | null> {
  const sidecars =
    (app.companions as { sidecars?: object[] } | undefined)?.sidecars ?? [];
  const shell = shellOf(app);
  const k8s = {
    listResourcesByLabel: async (_kc: string, kind: string) =>
      kind === 'Pod'
        ? [
            {
              status: { phase: 'Running' },
              metadata: { labels: { role: 'primary' } },
              spec: { containers: [{ name: 'db' }, ...sidecars] },
            },
          ]
        : [{ metadata: { name: 'db-svc' }, spec: { ports: [{ port: 1 }] } }],
    readObject: async () => ({}),
    execInPod: async (...args: unknown[]) => {
      const command = (args[4] as string[]).join(' ');
      const encoded = /echo (\S+) \| base64 -d/.exec(command)?.[1];
      return shell(
        encoded ? Buffer.from(encoded, 'base64').toString('utf8') : command,
      );
    },
  };
  const make = <T>(Engine: { prototype: T; new (...a: never[]): T }): T =>
    Object.assign(new Engine(...([] as never[])) as object, {
      k8s,
      encryption: { decrypt: (v: string) => v },
      appRepo: {
        findOne: async () => ({
          ...app,
          slug: 'db',
          k8sNamespace: 'ns',
          env: [],
        }),
      },
      clusterRepo: { findOne: async () => ({ kubeconfigEncrypted: 'kc' }) },
    }) as T;
  const registry = new ContinuousBackupEngineRegistry(
    make(PgBackrestService),
    make(MariadbPitrService),
    make(PostgresDumpService),
    make(MariadbDumpService),
    make(PgBackrestHaService),
  );
  const declared = app.labels?.[POLICY_LABEL];
  if (declared && !registry.supports(declared)) return null;
  return registry.chooseFor(declared, app.id).catch(() => null);
}

const app = (
  imageRef: string,
  engine: string | null,
  over: Partial<DescribedApp> = {},
): DescribedApp => ({
  id: 'app-1',
  name: 'App',
  imageRef,
  volumes: [{ name: 'data', mountPath: '/data' }] as never,
  labels: engine ? { [POLICY_LABEL]: engine } : {},
  ...over,
});

const ha = { databaseHa: { state: 'active', cluster: 'db-ha' } as never };

const CASES: Array<{
  what: string;
  app: DescribedApp;
  datastore: string;
  engine: string | null;
  dump?: boolean;
  /** Chosen, but Flui does not vouch for what comes out of it. */
  distrusted?: boolean;
}> = [
  {
    what: 'PostgreSQL from the catalog',
    app: app('flui-cloud/flui-postgres:17-dev', 'postgres'),
    datastore: 'postgres',
    engine: 'postgres',
  },
  {
    what: 'PostgreSQL highly available',
    app: app('flui-cloud/flui-postgres:17-dev', 'postgres', ha),
    datastore: 'postgres-ha',
    engine: 'postgres-ha',
  },
  {
    what: 'PostgreSQL highly available on another version',
    app: app('library/postgres:16', 'postgres', ha),
    datastore: 'postgres-ha',
    engine: 'postgres-ha',
    distrusted: true,
  },
  {
    what: 'PostgreSQL inside a bundle',
    app: app('library/postgres:16-alpine', 'postgres'),
    datastore: 'postgres-vendor',
    engine: 'postgres-dump',
    dump: true,
  },
  {
    what: 'PostgreSQL someone brought',
    app: app('library/postgres:16', null),
    datastore: 'postgres-vendor',
    engine: 'postgres-dump',
    dump: true,
  },
  {
    what: 'MariaDB with a companion of its major version',
    app: app('library/mariadb:12.3-noble', 'mariadb', {
      configFiles: changeLog,
      companions: shipper('12'),
    }),
    datastore: 'mariadb',
    engine: 'mariadb',
  },
  {
    what: 'MariaDB without the companion',
    app: app('library/mariadb:12.3-noble', 'mariadb', {
      configFiles: changeLog,
    }),
    datastore: 'mariadb-vendor',
    engine: 'mariadb-dump',
    dump: true,
  },
  {
    what: 'MariaDB with the companion and no change log',
    app: app('library/mariadb:12.3-noble', 'mariadb', {
      companions: shipper('12'),
    }),
    datastore: 'mariadb-vendor',
    engine: 'mariadb-dump',
    dump: true,
  },
  {
    what: 'MariaDB with a companion older than it',
    app: app('library/mariadb:12.3-noble', 'mariadb', {
      configFiles: changeLog,
      companions: shipper('11'),
    }),
    datastore: 'mariadb-other-companion',
    engine: 'mariadb',
    distrusted: true,
  },
  {
    what: 'MariaDB with a companion that names no version',
    app: app('library/mariadb:12.3-noble', 'mariadb', {
      configFiles: changeLog,
      companions: shipper('latest'),
    }),
    datastore: 'mariadb-other-companion',
    engine: 'mariadb',
    distrusted: true,
  },
  {
    what: 'MariaDB 11 with its companion',
    app: app('library/mariadb:11', 'mariadb', {
      configFiles: changeLog,
      companions: shipper('11'),
    }),
    datastore: 'mariadb-other-version',
    engine: 'mariadb',
  },
  {
    what: 'MariaDB 11 with the companion of a newer version',
    app: app('library/mariadb:11', 'mariadb', {
      configFiles: changeLog,
      companions: shipper('12.3'),
    }),
    datastore: 'mariadb-other-version',
    engine: 'mariadb',
  },
  {
    what: 'MariaDB 11 without the companion',
    app: app('library/mariadb:11', 'mariadb', { configFiles: changeLog }),
    datastore: 'mariadb-vendor',
    engine: 'mariadb-dump',
    dump: true,
  },
  {
    what: 'MariaDB someone brought',
    app: app('library/mariadb:12.3', null),
    datastore: 'mariadb-own',
    engine: null,
  },
  {
    what: 'MySQL someone brought',
    app: app('library/mysql:8.4', null),
    datastore: 'mariadb-own',
    engine: null,
  },
  {
    what: 'Redis someone brought',
    app: app('library/redis:8', null),
    datastore: 'redis-own',
    engine: null,
  },
  {
    what: 'MongoDB someone brought',
    app: app('library/mongo:8', null),
    datastore: 'unrecognised',
    engine: null,
  },
];

describe('the descriptor agrees with the backup engine Flui picks', () => {
  it.each(CASES.map((c) => [c.what, c] as const))('%s', async (_what, c) => {
    const engine = await chosenFor(c.app);
    const described = describeApp(c.app, []);
    const at = (mode: string) =>
      described.capabilities.find(
        (x) => x.mode === mode && x.reach === 'same_cluster',
      )!;

    expect({
      engine: engine?.engine ?? null,
      datastore: described.datastore,
    }).toEqual({ engine: c.engine, datastore: c.datastore });

    const recoversToAMoment =
      !!engine && engine.pointInTime !== false && !c.distrusted;
    expect(at('pitr').state).toBe(
      recoversToAMoment ? 'unverified' : 'unsupported',
    );
    if (c.distrusted) expect(at('restore').state).toBe('unsupported');
    expect(/scheduled dump/.test(at('restore').method ?? '')).toBe(!!c.dump);
  });
});
