import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppRevisionEntity } from '../../applications/entities/app-revision.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ScheduledJobEntity } from '../../applications/entities/scheduled-job.entity';
import { ApplicationManifestGeneratorService } from '../../applications/services/application-manifest-generator.service';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogSecretGeneratorService } from '../../catalog/services/catalog-secret-generator.service';
import { DbPoolerService } from '../../catalog/services/db-pooler.service';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { WireGuardPeerEntity } from '../../infrastructure/networking/entities/wireguard-peer.entity';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import type { ForeseenAddresses } from '../addresses/instance-addresses.service';
import type { CopyDestination, CopyRemap } from '../core/copy-remap.core';
import type { CopyRefusal, StackSnapshot } from '../core/stack-snapshot.core';
import type { CopyToCheck } from '../services/copy-images.service';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackEntity } from '../entities/stack.entity';
import { StackCopyReader } from '../services/stack-copy-reader.service';
import { StackCopyService } from '../services/stack-copy.service';
import {
  PROJECT,
  STACK_ID,
  copyRows,
  digest,
  seal,
  unseal,
} from './stack-copy-rows';
import { type CopyNote } from '../core/copy-notes.core';

export { SECRETS, STACK_ID, id, seal, unseal } from './stack-copy-rows';

const encryption = { encrypt: seal, decrypt: unseal } as never;

/**
 * A stack as Flui leaves one: `api` built from a repository with its own
 * PostgreSQL, Umami from the catalog with a database of its own, and a mail
 * server the whole project uses. Two unrelated applications run nearby.
 */
export function copyWorld() {
  const rows = copyRows();
  const { tables } = rows;
  const of = new Map<unknown, MemoryRepository<object>>([
    [StackEntity, new MemoryRepository(tables.stacks)],
    [StackInstanceEntity, new MemoryRepository(tables.instances)],
    [ApplicationEntity, new MemoryRepository(tables.apps)],
    [CatalogInstallEntity, new MemoryRepository(tables.installs)],
    [ApplicationServiceEntity, new MemoryRepository(tables.attached)],
    [AppRevisionEntity, new MemoryRepository(tables.revisions)],
    [ScheduledJobEntity, new MemoryRepository(tables.jobs)],
    [AppEndpointEntity, new MemoryRepository(tables.endpoints)],
    [AppBuildEntity, new MemoryRepository(tables.builds)],
    [ClusterEntity, new MemoryRepository(tables.clusters)],
    [WireGuardPeerEntity, new MemoryRepository(tables.peers)],
  ]);
  const manager = {
    find: (entity: unknown, query: object) => of.get(entity).find(query),
    findOne: (entity: unknown, query: never) => of.get(entity).findOne(query),
  };
  const levels: string[] = [];
  const reader = new StackCopyReader({
    manager,
    transaction: (level: string, work: (m: unknown) => unknown) => {
      levels.push(level);
      return work(manager);
    },
  } as never);
  const view = { id: STACK_ID, saved: true, partial: false };
  const refusals: { may?: Error } = {};
  /** Applications outside the stack that whoever asks may read. */
  const readable = new Set<string>();
  const secrets = new CatalogSecretGeneratorService();
  const poolers = Object.assign(Object.create(DbPoolerService.prototype), {
    encryption,
    secrets,
  }) as DbPoolerService;
  /** Where the addresses of the copy and what a cluster lacks come from. */
  const place = {
    addressesFor: async (
      _snapshot: unknown,
      { addresses = {} }: CopyDestination,
    ): Promise<ForeseenAddresses> => ({
      addresses,
      refused: [],
      noted: [],
    }),
    check: async (
      _snapshot: StackSnapshot,
      _remap: CopyRemap,
      _requestedBy: string | null,
    ) => ({
      refused: [] as CopyRefusal[],
      noted: [] as CopyNote[],
    }),
    imagesFor: async (
      _snapshot: StackSnapshot,
      _copy: CopyToCheck,
      _requestedBy: string | null,
    ) => ({ refused: [] as CopyRefusal[], noted: [] as CopyNote[] }),
  };
  const service = new StackCopyService(
    reader,
    { get: async () => view } as never,
    {
      assertCanInProject: async () => {
        if (refusals.may) throw refusals.may;
      },
      filterReadable: async (_user: unknown, apps: ApplicationEntity[]) =>
        apps.filter((a) => readable.has(a.id)),
    } as never,
    encryption,
    new ApplicationManifestGeneratorService(encryption),
    secrets,
    poolers,
    place as never,
  );
  Object.assign(service, { pause: async () => {} });

  const instance = (more: Partial<CopyDestination> = {}): CopyDestination => ({
    kind: 'instance',
    code: 'c0d3x1',
    namespace: 'i-shop-c0d3x1',
    clusterId: 'c1',
    projectId: PROJECT,
    ...more,
  });
  /** Right next to the source: the same project, cluster and space. */
  const clone = (more: Partial<CopyDestination> = {}): CopyDestination => ({
    kind: 'clone',
    code: 'c1on3e',
    namespace: 'p-shop',
    clusterId: 'c1',
    projectId: PROJECT,
    ...more,
  });
  return {
    ...rows,
    repositories: of,
    service,
    place,
    reader,
    view,
    refusals,
    readable,
    levels,
    instance,
    clone,
    digest,
  };
}

export type CopyWorld = ReturnType<typeof copyWorld>;
