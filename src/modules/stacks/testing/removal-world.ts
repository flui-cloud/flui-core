import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { byCodeUnit } from '../../../common/utils/by-code-unit.util';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { InstanceAddressesRemoval } from '../removal/instance-addresses.removal';
import { InstanceBelongingsRemoval } from '../removal/instance-belongings.removal';
import { InstanceBuildsRemoval } from '../removal/instance-builds.removal';
import type { InstanceData } from '../data/instance-data.core';
import { InstanceCopiesRemoval } from '../removal/instance-copies.removal';
import { InstanceJobsService } from '../data/instance-jobs.service';
import { InstanceCredentialsRemoval } from '../removal/instance-credentials.removal';
import { InstanceDnsCopies } from '../removal/instance-dns-copies';
import { InstanceMembersRemoval } from '../removal/instance-members.removal';
import { InstanceOutside } from '../removal/instance-outside';
import { InstanceOwnership } from '../removal/instance-ownership';
import { InstanceRemovalService } from '../removal/instance-removal.service';
import { InstanceSpaceRemoval } from '../removal/instance-space.removal';
import { FinalBackupPort } from '../removal/removal-scope';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { ID, type Table, removalRows } from './removal-rows';
import { memoryInstances } from './removal-instances';
import { removalJobs } from './removal-jobs';
import { outsideWorld } from './removal-outside';
import { wireRealCopy } from './wire-copies';

export { CODE, ID, SPACE } from './removal-rows';
export { RAW, volume } from './removal-outside';

class Died extends Error {}

/**
 * An instance with a web application and a database, beside a permanent
 * application, over whatever tables it is given. What Flui asks of the outside
 * is asked of the stand-ins here, and finished by `settle`, as jobs do.
 */
export function removalWorld(
  given: {
    tables?: Record<string, Table>;
    instances?: StackInstancesRepository;
    finalBackup?: FinalBackupPort;
  } = {},
) {
  const rows = removalRows(given.tables);
  const {
    outside,
    record,
    answering,
    kubernetes,
    provider,
    copy,
    endpoints,
    reconciliation,
  } = outsideWorld(rows);
  const { deploys, installer, settle } = removalJobs(rows, outside);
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
  const forgets =
    (set: Set<string>, what: Parameters<typeof answering>[0]) =>
    async (id: string) => {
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
      new InstanceJobsService(fused(kubernetes) as never),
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
      wireRealCopy(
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
