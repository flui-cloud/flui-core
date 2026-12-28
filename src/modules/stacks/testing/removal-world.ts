import { NotFoundException } from '@nestjs/common';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { recordsOf } from '../../dns/utils/dns-release.core';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { INSTANCE_LABEL } from '../../infrastructure/egress/egress-policy.core';
import { LEAVING_STATES } from '../core/instance-removal.core';
import {
  StackInstanceState as S,
  WANTED_STATES,
  canMove,
} from '../core/stack-instance-state.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { InstanceAddressesRemoval } from '../removal/instance-addresses.removal';
import { InstanceBelongingsRemoval } from '../removal/instance-belongings.removal';
import { InstanceBuildsRemoval } from '../removal/instance-builds.removal';
import { RealCopyService } from '../data/real/real-copy.service';
import type { InstanceData } from '../data/instance-data.core';
import { InstanceCopiesRemoval } from '../removal/instance-copies.removal';
import { InstanceCredentialsRemoval } from '../removal/instance-credentials.removal';
import { InstanceDnsCopies } from '../removal/instance-dns-copies';
import { InstanceMembersRemoval } from '../removal/instance-members.removal';
import { InstanceOutside } from '../removal/instance-outside';
import { InstanceOwnership } from '../removal/instance-ownership';
import { InstanceRemovalService } from '../removal/instance-removal.service';
import { InstanceSpaceRemoval } from '../removal/instance-space.removal';
import { FinalBackupPort } from '../removal/removal-scope';
import {
  HeldInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import { byCodeUnit } from '../../../common/utils/by-code-unit.util';

export const ID = {
  instance: '10000000-0000-4000-8000-000000000001',
  cluster: '10000000-0000-4000-8000-000000000002',
  zone: '10000000-0000-4000-8000-000000000003',
  web: '10000000-0000-4000-8000-000000000011',
  db: '10000000-0000-4000-8000-000000000012',
  dbInstall: '10000000-0000-4000-8000-000000000013',
  shared: '10000000-0000-4000-8000-000000000021',
  owner: '10000000-0000-4000-8000-000000000031',
};
export const CODE = 'k3x9q2';
export const SPACE = `i-shop-${CODE}`;
const ADDRESS = '203.0.113.7';

type Row = Record<string, any>;
type Table = MemoryRepository<Row> & Record<string, any>;

interface Thing {
  kind: string;
  metadata: Row;
  spec?: Row;
  status?: Row;
}

class Died extends Error {}

/**
 * An instance with a web application and a database, beside a permanent
 * application, over whatever tables it is given. What Flui asks of the outside
 * is asked of the stand-ins here, and finished by `settle`, as jobs do.
 */
/** What a program says of something that does not answer: never for people. */
export const RAW = 'connect ETIMEDOUT 10.0.0.4:6443';

export function removalWorld(
  given: {
    tables?: Record<string, Table>;
    instances?: StackInstancesRepository;
    finalBackup?: FinalBackupPort;
  } = {},
) {
  const table = (name: string, rows: Row[]): Table =>
    given.tables?.[name] ?? (new MemoryRepository<Row>(rows) as Table);
  const place = { clusterId: ID.cluster, k8sNamespace: SPACE };
  const app = (id: string, name: string, more: Row = {}): Row => ({
    id,
    name,
    slug: `${name}-${CODE}`,
    componentName: name,
    status: 'running',
    kind: 'APPLICATION',
    stackInstanceId: ID.instance,
    metadata: {},
    labels: {},
    systemProtected: false,
    imageRegistryHost: 'registry.example.com',
    sourceConfig: { repositoryId: ID.owner },
    createdAt: new Date(),
    deletedAt: null,
    userId: ID.owner,
    ...place,
    ...more,
  });
  const rows = {
    instances: table('instances', [
      {
        id: ID.instance,
        code: CODE,
        stackId: null,
        clusterId: ID.cluster,
        projectId: ID.owner,
        namespace: SPACE,
        state: S.REMOVING,
        generation: 2,
        requestedBy: null,
        dependencyChoices: [{ name: 'mail', address: 'smtp://u:p@mail' }],
        remains: [],
        lockToken: null,
        lockExpiresAt: null,
        cleaningSince: new Date(),
        updatedAt: new Date(),
        lastError: null,
      },
    ]),
    clusters: table('clusters', [
      {
        id: ID.cluster,
        name: 'prod',
        status: 'ready',
        deletedAt: null,
        kubeconfigEncrypted: 'sealed',
        masterIpAddress: ADDRESS,
        nodes: [],
        metadata: {},
      },
    ]),
    applications: table('applications', [
      app(ID.web, 'web'),
      app(ID.db, 'db', {
        kind: 'DATABASE',
        metadata: { catalogInstallId: ID.dbInstall },
        labels: { 'flui.cloud/catalog-install': ID.dbInstall },
      }),
      app(ID.shared, 'auth', {
        slug: 'auth',
        componentName: null,
        stackInstanceId: null,
        k8sNamespace: 'p-shop',
      }),
    ]),
    installs: table('installs', [
      {
        id: ID.dbInstall,
        displayName: 'PostgreSQL',
        componentName: 'db',
        stackInstanceId: ID.instance,
        clusterId: ID.cluster,
        applicationIds: [ID.db],
        status: CatalogInstallStatus.RUNNING,
        deletedAt: null,
      },
    ]),
    builds: table('builds', [
      build('b1', ID.web, 'BUILDING', { externalRunId: '1' }),
      build('b2', ID.shared, 'BUILDING', { externalRunId: '2' }),
    ]),
    keys: table('keys', [
      { id: 'k1', revoked: false, applicationIds: [ID.web], projectIds: null },
      {
        id: 'k2',
        revoked: false,
        applicationIds: [ID.web, ID.shared],
        projectIds: null,
      },
    ]),
    grants: table('grants', [
      {
        id: 'g1',
        scopeType: 'selector',
        selector: { slugs: [`web-${CODE}`] },
      },
      {
        id: 'g2',
        scopeType: 'selector',
        selector: { slugs: [`web-${CODE}`, 'auth'] },
      },
    ]),
    shares: table('shares', [{ id: 's1', appId: ID.db, revokedAt: null }]),
    endpoints: table('endpoints', [
      {
        id: 'e1',
        applicationId: ID.web,
        fqdn: `web-${CODE}.shop.example`,
        dnsRecordType: 'A',
        ...place,
      },
    ]),
    zones: table('zones', [
      { id: ID.zone, zoneName: 'shop.example', providerZoneId: 'z' },
    ]),
    assignments: table('assignments', []),
    replicas: table('replicas', []),
    artifacts: table('artifacts', []),
  };
  if (!given.tables?.assignments) {
    rows.assignments.rows.push({
      id: 'a1',
      clusterId: ID.cluster,
      dnsZone: rows.zones.rows[0],
    });
  }

  const labelled = {
    'managed-by': 'flui-cloud',
    'flui-cluster-id': ID.cluster,
  };
  const record = (name: string, more: Row = {}): Row => ({
    recordId: `r-${name}`,
    name,
    type: 'A',
    value: ADDRESS,
    labels: labelled,
    ...more,
  });
  const outside = {
    /** On the cluster. */
    things: [
      thing('Namespace', SPACE, undefined, {
        [INSTANCE_LABEL]: ID.instance,
      }),
      thing('Namespace', 'p-shop'),
      thing('Deployment', 'web', SPACE, { 'flui-app-id': ID.web }),
      thing('PersistentVolumeClaim', 'data-db-0', SPACE, {
        'flui-app-id': ID.db,
      }),
      thing('Deployment', 'auth', 'p-shop', { 'flui-app-id': ID.shared }),
      volume('pv-1', SPACE, 'Delete'),
      volume('pv-2', 'p-shop', 'Delete'),
    ] as Thing[],
    records: [record(`web-${CODE}`), record('auth')],
    /** At another provider, where the zone has a copy. */
    copies: [] as Row[],
    /** Something of the original is stopped for its copy, and does not start again yet. */
    isOriginalStopped: false,
    clients: new Set([ID.web, ID.shared]),
    /** Clients that installs from the catalog sign in with. */
    installClients: new Set<string>(),
    accounts: new Set([ID.web, ID.shared]),
    images: new Set([ID.web, ID.shared]),
    credentials: new Set([ID.web, ID.db, ID.shared]),
    runs: new Set(['1', '2']),
    /** What does not answer, or refuses. */
    down: new Set<
      'cluster' | 'dns' | 'copy' | 'identity' | 'messages' | 'images' | 'github'
    >(),
    /** Kinds the cluster never finishes removing. */
    stuck: new Set<string>(),
    /** Where the identity service is. */
    identity: 'there' as 'there' | 'gone' | 'lost',
    /** Every service Flui was allowed to take along. */
    allowed: [] as string[][],
  };
  type Outside = Parameters<typeof outside.down.add>[0];
  const answering = (what: Outside) => {
    if (outside.down.has(what)) throw new Error(`${RAW} (${what})`);
  };

  const kubernetes = {
    getResource: async (_k: string, kind: string, name: string) => {
      answering('cluster');
      return outside.things.find(
        (t) => t.kind === kind && t.metadata.name === name,
      );
    },
    listResourcesOrThrow: async (_k: string, kind: string, by: string) => {
      answering('cluster');
      const [, label, ids] = /^(\S+) in \((.*)\)$/.exec(by) ?? [];
      return outside.things.filter(
        (t) =>
          t.kind === kind &&
          (!label || ids.split(',').includes(t.metadata.labels?.[label])),
      );
    },
    deleteResource: async (
      _k: string,
      kind: string,
      name: string,
      space: string,
    ) => {
      answering('cluster');
      outside.things = outside.things.filter(
        ({ kind: k, metadata }) =>
          k !== kind || metadata.name !== name || metadata.namespace !== space,
      );
    },
    listPodsByLabel: async (_k: string, space: string, by: string) => {
      answering('cluster');
      const [label, value] = by.split('=');
      return outside.things.filter(
        ({ kind, metadata }) =>
          kind === 'Pod' &&
          metadata.namespace === space &&
          metadata.labels?.[label] === value,
      );
    },
    deleteNamespace: async (_k: string, name: string) => {
      answering('cluster');
      const space = outside.things.find(
        (t) => t.kind === 'Namespace' && t.metadata.name === name,
      )!;
      space.metadata.deletionTimestamp = 'now';
    },
  };
  const provider = {
    listRecords: async () => {
      answering('dns');
      return [...outside.records];
    },
    deleteRecord: async (_zone: string, id: string) => {
      answering('dns');
      outside.records = outside.records.filter((r) => r.recordId !== id);
    },
  };
  const copy = {
    listRecords: async () => {
      answering('copy');
      return [...outside.copies];
    },
  };
  const endpoints = {
    getEndpoint: async (id: string) => {
      const row = await rows.endpoints.findOne({ where: { id } });
      if (!row) throw new NotFoundException();
      return {
        ...row,
        clusterDnsZone: {
          dnsZone: (await rows.zones.find({ where: { id: ID.zone } }))[0],
        },
      };
    },
    otherRoutesOnHost: async ({ id, fqdn }: Row) =>
      (await rows.endpoints.find({ where: { fqdn } })).filter(
        (e) => e.id !== id,
      ),
    deleteEndpoint: async (id: string) => {
      await rows.endpoints.delete({ id });
    },
  };
  const reconciliation = {
    deleteEndpointResources: async (
      id: string,
      { onlyOwnDns }: { onlyOwnDns?: boolean } = {},
    ) => {
      const row = await rows.endpoints.findOne({ where: { id } });
      answering('dns');
      const name = (row!.fqdn as string).split('.')[0];
      const [cluster] = await rows.clusters.find({ where: { id: ID.cluster } });
      const goes = onlyOwnDns ? recordsOf(cluster as never) : () => true;
      outside.records = outside.records.filter(
        (r) => r.name !== name || !goes(r as never),
      );
    },
  };

  const deploys = {
    deleteApplication: async (
      id: string,
      _by: unknown,
      shown: Row,
    ): Promise<{ errorMessage?: string }> => {
      outside.allowed.push(shown.services);
      await rows.applications.update({ id }, { status: 'deleting' });
      return {};
    },
  };
  const installer = {
    uninstall: async (id: string, _by: unknown, shown: Row) => {
      outside.allowed.push(shown.services);
      await rows.installs.update(
        { id },
        { status: CatalogInstallStatus.UNINSTALLING },
      );
      const [install] = await rows.installs.find({ where: { id } });
      for (const part of install.applicationIds) {
        await rows.applications.update({ id: part }, { status: 'deleting' });
      }
      return { operation: {} };
    },
  };

  /** What jobs and the cluster do in their own time between two passes. */
  const settle = async () => {
    const reachable = !outside.down.has('cluster');
    const { status } = (
      await rows.clusters.find({ where: { id: ID.cluster } })
    )[0];
    const gone = ['deleted', 'lost'].includes(status);
    for (const row of await rows.applications.find()) {
      if (row.status !== 'deleting' || row.deletedAt) continue;
      if (!gone) {
        if (!reachable) continue;
        const own = (t: Thing) => t.metadata.labels?.['flui-app-id'] === row.id;
        outside.things = outside.things.filter(
          (t) => !own(t) || outside.stuck.has(t.kind),
        );
        if (outside.things.some(own)) continue;
      }
      await rows.endpoints.delete({ applicationId: row.id });
      await rows.applications.update({ id: row.id }, { deletedAt: new Date() });
    }
    const live = new Set(
      (await rows.applications.find())
        .filter((a) => !a.deletedAt)
        .map((a) => a.id),
    );
    for (const row of await rows.installs.find()) {
      if (row.status !== CatalogInstallStatus.UNINSTALLING || row.deletedAt)
        continue;
      if (row.applicationIds.some((id: string) => live.has(id))) continue;
      await rows.installs.update({ id: row.id }, { deletedAt: new Date() });
    }
    if (!reachable || outside.stuck.has('Namespace')) return;
    for (const space of outside.things.filter(
      (t) => t.metadata.deletionTimestamp,
    )) {
      const { name } = space.metadata;
      outside.things = outside.things.filter(
        (t) =>
          t !== space &&
          t.metadata.namespace !== name &&
          !(
            t.spec?.claimRef?.namespace === name &&
            t.spec.persistentVolumeReclaimPolicy === 'Delete'
          ),
      );
    }
  };

  const fuse: { left: number; dead: boolean } = { left: Infinity, dead: false };
  const run = { used: 0 };
  /** Counts what `target` is asked, and dies at the one the fuse says. */
  const fused = <T extends object>(target: T, only?: string[]): T =>
    new Proxy(target, {
      get(owner, key, self) {
        const value = Reflect.get(owner, key, self);
        if (typeof value !== 'function') return value;
        if (only && !only.includes(String(key))) return value.bind(owner);
        return (...asked: unknown[]) => {
          if (fuse.dead) return Promise.reject(new Died('dead'));
          run.used++;
          if (--fuse.left < 0) {
            fuse.dead = true;
            return Promise.reject(new Died('dead'));
          }
          return value.apply(owner, asked);
        };
      },
    });
  const written = <T extends object>(target: T) =>
    fused(target, ['update', 'delete']) as never;
  const forgets = (set: Set<string>, what: Outside) => async (id: string) => {
    if (!set.has(id)) return;
    answering(what);
    set.delete(id);
  };
  const lookup = given.tables
    ? new ApplicationsRepository(rows.applications as never)
    : ({
        findByIdsLite: async (ids: string[]) =>
          rows.applications.rows.filter(
            (a) => ids.includes(a.id) && !a.deletedAt,
          ),
        findByCatalogInstall: async (id: string) =>
          rows.applications.rows.filter(
            (a) =>
              a.labels['flui.cloud/catalog-install'] === id && !a.deletedAt,
          ),
      } as never);
  const ownership = new InstanceOwnership(rows.endpoints as never, lookup);
  const dnsProviders = {
    forZoneOrFail: () => fused(provider),
    getDnsProviderOrFail: () => fused(copy),
  } as never;
  const repositories = {
    findOwnedById: async () => ({
      owner: 'acme',
      repositoryName: 'shop',
      repositoryFullName: 'acme/shop',
      userId: ID.owner,
    }),
  } as never;

  const instances =
    given.instances ?? (memoryInstances(rows.instances) as never);
  const service = new InstanceRemovalService(
    fused(instances),
    rows.clusters as never,
    rows.applications as never,
    rows.installs as never,
    { assertCanOnInstance: async () => undefined } as never,
    ownership,
    new InstanceBuildsRemoval(
      written(rows.builds),
      fused({ cancelBuild: async () => undefined }) as never,
      repositories,
      fused({
        cancelWorkflowRun: async (
          _u: string,
          _o: string,
          _r: string,
          id: string,
        ) => {
          answering('github');
          outside.runs.delete(id);
        },
        getWorkflowRunStatus: async (
          _u: string,
          _o: string,
          _r: string,
          id: string,
        ) => ({ status: outside.runs.has(id) ? 'in_progress' : 'completed' }),
      }) as never,
    ),
    new InstanceCredentialsRemoval(
      written(rows.keys),
      written(rows.grants),
      written(rows.shares),
      fused({
        revokeForApplication: async (id: string) => {
          outside.credentials.delete(id);
        },
      }) as never,
      fused({
        forget: async (id: string) => {
          if (outside.identity === 'there') {
            await forgets(outside.clients, 'identity')(id);
          }
          return outside.identity !== 'lost';
        },
      }) as never,
      written(rows.installs),
      {
        whereabouts: async () => outside.identity,
        resolve: async () => ({
          pool: fused({
            deleteClient: async (_project: string, id: string) =>
              forgets(outside.installClients, 'identity')(id),
          }),
        }),
      } as never,
      {} as never,
    ),
    new InstanceAddressesRemoval(
      rows.endpoints as never,
      rows.zones as never,
      rows.assignments as never,
      fused(endpoints) as never,
      fused(reconciliation) as never,
      dnsProviders,
      new InstanceDnsCopies(rows.replicas as never, dnsProviders),
    ),
    new InstanceMembersRemoval(
      rows.applications as never,
      rows.installs as never,
      ownership,
      fused(deploys) as never,
      fused(installer) as never,
    ),
    new InstanceBelongingsRemoval(
      fused({ forget: forgets(outside.accounts, 'messages') }) as never,
      fused({
        clearRepository: async (id: string) => {
          answering('images');
          outside.images.delete(id);
          return [];
        },
      }) as never,
      { mode: 'flui' } as never,
    ),
    new InstanceSpaceRemoval(
      rows.applications as never,
      fused(kubernetes) as never,
      { decrypt: (sealed: string) => sealed } as never,
    ),
    new InstanceOutside(
      rows.builds as never,
      rows.applications as never,
      rows.artifacts as never,
      repositories,
      { isBackendPollingOnly: () => false } as never,
      { mode: 'flui' } as never,
    ),
    new InstanceCopiesRemoval(
      instances,
      new RealCopyService(
        fused(kubernetes) as never,
        {} as never,
        {} as never,
        {} as never,
        {
          giveBack: async (
            _k: string,
            { real }: Pick<InstanceData, 'real'>,
          ) => {
            if (outside.isOriginalStopped) return false;
            if (real?.stop) real.stop.endedAt = new Date().toISOString();
            return true;
          },
        } as never,
      ),
      { decrypt: (sealed: string) => sealed } as never,
    ),
    given.finalBackup ?? { advance: async () => null },
  );

  const instance = async () =>
    (await rows.instances.findOne({
      where: { id: ID.instance },
    })) as StackInstanceEntity;

  return {
    rows,
    outside,
    deploys,
    service,
    settle,
    instance,
    record,
    /** Dies at the `n`th thing asked of anybody, before it is done. Counted from now. */
    dieAt: (n: number) => {
      fuse.left = n;
    },
    /** Another process, once the lock of the dead one has run out. */
    restart: async () => {
      Object.assign(fuse, { left: Infinity, dead: false });
      await rows.instances.update({ id: ID.instance }, {
        lockToken: null,
        lockExpiresAt: null,
      } as never);
    },
    used: () => run.used,
    /** Passes until nothing more is to be done, or `most` of them. */
    finish: async (most = 8) => {
      for (let pass = 0; pass < most; pass++) {
        const { again } = await service.advance(ID.instance);
        if (!again) break;
        await settle();
      }
      return instance();
    },
    /** Everything that is left, to compare two ways of getting there. */
    whatIsLeft: async () => ({
      things: outside.things.map(
        (t) => `${t.kind}/${t.metadata.namespace ?? ''}/${t.metadata.name}`,
      ),
      records: outside.records.map((r) => r.name),
      clients: [...outside.clients],
      accounts: [...outside.accounts],
      images: [...outside.images],
      credentials: [...outside.credentials],
      runs: [...outside.runs],
      applications: (await rows.applications.find())
        .filter((a) => !a.deletedAt)
        .map((a) => a.id),
      endpoints: (await rows.endpoints.find()).map((e) => e.fqdn),
      keys: (await rows.keys.find()).filter((k) => !k.revoked).map((k) => k.id),
      grants: (await rows.grants.find()).map((g) => g.id),
      builds: (await rows.builds.find())
        .map((b) => `${b.id} ${b.status}`)
        .sort(byCodeUnit),
    }),
  };
}

export type RemovalWorld = ReturnType<typeof removalWorld>;

function build(id: string, applicationId: string, status: string, more: Row) {
  return {
    id,
    applicationId,
    status,
    provider: 'GITHUB_ACTIONS',
    createdAt: new Date(),
    ...more,
  };
}

function thing(
  kind: string,
  name: string,
  namespace?: string,
  labels: Row = {},
): Thing {
  return { kind, metadata: { name, namespace, labels } };
}

export function volume(name: string, namespace: string, policy: string): Thing {
  return {
    kind: 'PersistentVolume',
    metadata: { name },
    spec: {
      persistentVolumeReclaimPolicy: policy,
      claimRef: { namespace, name: 'data-db-0' },
    },
  };
}

/** The rules the real repository puts in its conditions, over rows in memory. */
function memoryInstances(rows: MemoryRepository<Row>) {
  const row = () => rows.rows[0];
  const holds = (h: HeldInstance) =>
    row().lockToken === h.token && row().generation === h.generation;
  let tokens = 0;
  const save = (set: Row) => {
    Object.assign(row(), set, { updatedAt: new Date() });
    return true;
  };
  return {
    findById: async (id: string) => {
      const found = await rows.findOne({ where: { id } });
      return found && structuredClone(found);
    },
    dataOf: async () => row().data ?? null,
    hold: async (id: string, ttl: number) => {
      if (row().lockToken && row().lockExpiresAt > new Date()) return null;
      if (row().state === S.REMOVED) return null;
      const token = `t${++tokens}`;
      save({ lockToken: token, lockExpiresAt: new Date(Date.now() + ttl) });
      return { id, token, generation: row().generation };
    },
    keep: async (h: HeldInstance) => holds(h),
    release: async (h: HeldInstance) => {
      if (holds(h)) save({ lockToken: null, lockExpiresAt: null });
    },
    note: async (h: HeldInstance, facts: Row) =>
      holds(h) && LEAVING_STATES.includes(row().state) && save(facts),
    move: async (h: HeldInstance, to: S, facts: Row = {}) =>
      holds(h) &&
      canMove(row().state, to) &&
      save({
        state: to,
        ...facts,
        ...(to === S.REMOVED
          ? { remains: facts.remains ?? [], removedAt: new Date() }
          : {}),
      }),
    abandon: async () =>
      canMove(row().state, S.ABANDONED) && save({ state: S.ABANDONED }),
    leaving: () => rows.find({ where: {} }),
    clustersInUse: async () =>
      WANTED_STATES.includes(row().state) ? [row().clusterId] : [],
    requestRemovalOn: async () =>
      save({ state: S.REMOVING, cleaningSince: new Date() }),
  };
}
