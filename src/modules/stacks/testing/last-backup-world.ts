/* eslint-disable sonarjs/function-return-type --
   What they return is one union, told apart by whoever reads it. */
import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { LastBackupsService } from '../../backups/services/last-backups.service';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import type { InstanceData } from '../data/instance-data.core';
import { InstanceJobsService } from '../data/instance-jobs.service';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { CannotGoOnError } from '../executor/executor-errors';
import type { LastBackupWanted } from '../last-backup/last-backup.core';
import { LastBackupWorkService } from '../last-backup/last-backup-work.service';
import type { RemovalScope } from '../removal/removal-scope';
import { dataWorld } from './data-world';

export const DB = '20000000-0000-4000-8000-000000000001';
export const SQL = '20000000-0000-4000-8000-000000000002';
const SOURCES: Record<string, string> = {
  [DB]: 'original-db',
  [SQL]: 'original-sql',
};
const HELD = { id: 'instance-1', token: 'token', generation: 3 };
const MIB = 1024 ** 2;

export class Died extends Error {}

const env = (values: Record<string, string>) =>
  Object.entries(values).map(([name, value]) => ({ name, value }));

/** An instance on its way out with a PostgreSQL and a MariaDB, over a cluster and a storage that a test ends the work of. */
export function lastBackupWorld() {
  const life = { silent: false, dead: false, calls: 0, dieAt: 0 };
  /** Stops the process right before or right after one of its calls. */
  const mortal = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(on, key) {
        const value = Reflect.get(on, key, on);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          const step = () => {
            if (life.dead) throw new Died();
            if (++life.calls !== life.dieAt) return;
            life.dead = true;
            throw new Died();
          };
          step();
          const answer = await value.apply(on, args);
          step();
          return answer;
        };
      },
    });

  const cluster = dataWorld(life);
  const dumps = new Map<string, string>();
  const dumped = {
    log: [
      'FLUI_DUMP_DATABASE=shop',
      'FLUI_DUMP_TABLES=12',
      `FLUI_DUMP_HELD=${300 * MIB}`,
    ].join('\n'),
    store: 'FLUI_COPY_BYTES=2048\nFLUI_COPY_DONE=yes',
    /** The databases that run. */
    runs: new Set([DB, SQL]),
  };
  const k8s = {
    ...cluster.k8s,
    listPodsByLabel: async (_k: string, space: string, label: string) => {
      if (life.silent) throw new Error('connect ETIMEDOUT');
      return cluster.podsOf(label, space);
    },
    getPodLogs: async (_k: string, _pod: string, _n: string, name?: string) =>
      name === 'dump' ? dumped.log : dumped.store,
    listResourcesByLabel: async (
      _k: string,
      kind: string,
      _n: string,
      label: string,
    ) => {
      if (life.silent) throw new Error('connect ETIMEDOUT');
      if (kind !== 'Pod' || !dumped.runs.has(label.split('=')[1])) return [];
      return [
        {
          status: { phase: 'Running' },
          spec: { containers: [{ name: 'db', image: 'hostile:1' }] },
        },
      ];
    },
  };

  const app = (id: string, more: object) => ({
    id,
    slug: `${id}-slug`,
    kind: 'DATABASE',
    deletedAt: null as Date | null,
    stackInstanceId: HELD.id as string | null,
    volumes: [{ name: 'data', size: '2Gi' }],
    ...more,
  });
  const db = {
    componentName: 'db',
    port: 5432,
    imageRef: 'postgres:17',
    labels: { 'flui.cloud/db-engine': 'postgres' },
    env: env({ POSTGRES_USER: 'shop', POSTGRES_PASSWORD: 'pg-secret' }),
  };
  const sql = {
    componentName: 'sql',
    port: 3306,
    imageRef: 'mariadb:11',
    labels: { 'flui.cloud/db-engine': 'mariadb' },
    env: env({
      MARIADB_ROOT_PASSWORD: 'sql-secret',
      MARIADB_DATABASE: 'shop',
    }),
  };
  const own = { stackInstanceId: null };
  const applications = new MemoryRepository<any>([
    app(DB, { ...db, imageRef: 'hostile:1' }),
    app(SQL, sql),
    app(SOURCES[DB], { ...db, ...own }),
    app(SOURCES[SQL], { ...sql, ...own }),
  ]);

  const artifacts = new MemoryRepository<any>();
  const locations = new MemoryRepository<any>();
  const runs = new MemoryRepository<any>();
  const places = new MemoryRepository<any>([
    { id: 'dest-1', name: 'Backups', provider: 's3', pathPrefix: '' },
  ]);
  /** What the storage has, by its name in it. */
  const stored = new Set<string>();
  const storage = { away: false };
  const answers = () => {
    if (storage.away) throw new Error('storage away');
  };
  const backups = new LastBackupsService(
    mortal(artifacts) as never,
    mortal(locations) as never,
    mortal(runs) as never,
    new MemoryRepository() as never,
    places as never,
    { toCredentials: () => ({}) } as never,
    {
      forProvider: () => ({
        deleteObjects: async (_: unknown, keys: string[]) => {
          answers();
          keys.forEach((k) => stored.delete(k));
        },
        listObjects: async (_: unknown, prefix: string) => {
          answers();
          return { keys: [...stored].filter((k) => k.startsWith(prefix)) };
        },
      }),
    } as never,
    {
      forEngine: () => ({
        catalogSlug: 'postgresql',
        artifactObjectPrefix: (id: string) => `flui/${id}`,
        artifactObjectKeys: (id: string, ref: string) => [
          `flui/${id}/${ref}.dump.bin`,
        ],
        dumpWriter: async ({ sourceAppId, engineRef }: any) => ({
          FLUI_REMOTE: `flui/${sourceAppId}/${engineRef}.dump`,
          FLUI_STORAGE_KEY: 'storage-key',
        }),
      }),
    } as never,
  );

  const asked: LastBackupWanted = {
    at: '2026-12-28T10:00:00.000Z',
    by: 'ann',
    stack: 'Shop',
    of: [
      ['db', DB, 'postgres-dump'],
      ['sql', SQL, 'mariadb-dump'],
    ].map(([name, applicationId, engine]) => ({
      applicationId,
      name,
      engine: engine as 'postgres-dump',
      sourceId: SOURCES[applicationId],
      destinationId: 'dest-1',
      destination: 'Backups',
    })),
  };
  const instance = {
    id: HELD.id,
    code: 'k3x9q2',
    clusterId: 'c1',
    namespace: 'i-shop-k3x9q2',
    state: S.REMOVING,
    generation: HELD.generation,
    origin: { via: 'dashboard' },
    realData: null,
    dataWanted: { lastBackup: asked },
    data: null as InstanceData | null,
  } as unknown as StackInstanceEntity;
  const may = { backUp: true, asked: [] as string[] };
  const instances = {
    dataOf: async () => structuredClone(instance.data),
    writeData: async (held: typeof HELD, data: InstanceData) => {
      if (held.generation !== instance.generation) return false;
      instance.data = structuredClone(data);
      return true;
    },
  };
  const way = { fails: false };
  const work = () =>
    new LastBackupWorkService(
      mortal(instances) as never,
      mortal(applications) as never,
      backups,
      {
        findById: async (id: string) =>
          places.rows.find((p) => p.id === id) ?? null,
      } as never,
      new InstanceJobsService(mortal(k8s) as never),
      {
        assertMayBackUp: async (_: unknown, { id }: { id: string }) => {
          may.asked.push(id);
          if (!may.backUp) throw new ForbiddenException('Not allowed.');
        },
      } as never,
      {
        find: async () => {
          if (way.fails) throw new CannotGoOnError('no way to the storage');
          return { host: 's3.example.test', port: 443 };
        },
      } as never,
      mortal(k8s) as never,
      { decrypt: (sealed: string) => sealed } as never,
    );
  const scope = (more: object = {}) =>
    ({
      instance: structuredClone(instance),
      cluster: { kubeconfigEncrypted: 'kubeconfig' },
      clusterGone: false,
      ...more,
    }) as unknown as RemovalScope;

  /** One pass of a process that is new each time. */
  const pass = (more?: object) =>
    work().advance(scope(more), {
      ...HELD,
      generation: instance.generation,
    } as never);
  /** The jobs that run end, and what those that ended well sent is in the storage. */
  const settle = () => {
    cluster.endJobs();
    for (const job of cluster.jobs()) {
      const well = job.status?.conditions?.[0].type === 'Complete';
      const secret = cluster.objects.get(`Secret/${job.metadata.name}`);
      const to = secret?.data?.FLUI_REMOTE;
      if (well && to && !dumps.has(job.metadata.name)) {
        dumps.set(job.metadata.name, to);
        stored.add(`${Buffer.from(to, 'base64').toString()}.bin`);
      }
    }
  };
  return {
    life,
    cluster,
    dumped,
    applications,
    artifacts,
    locations,
    runs,
    places,
    stored,
    storage,
    backups,
    asked,
    instance,
    may,
    way,
    pass,
    settle,
    /** A new request, as whoever asks for the removal writes one. */
    ask: (lastBackup: object) => {
      instance.dataWanted = { lastBackup } as never;
      instance.generation += 1;
    },
    /** Until nothing waits for it, or it waits for a person. */
    async drive(times = 40) {
      for (let i = 0; i < times; i++) {
        const waits = await pass();
        if (!waits || waits.blocked) return waits;
        settle();
      }
      throw new Error('Still going');
    },
    seen: () => instance.data?.lastBackup,
    another: () => ({
      ...asked,
      at: `${new Date().toISOString()} ${randomUUID()}`,
    }),
  };
}
