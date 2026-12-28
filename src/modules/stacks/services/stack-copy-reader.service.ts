import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  FindOptionsWhere,
  In,
  IsNull,
} from 'typeorm';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { AppBuildStatus } from '../../app-builds/enums/app-build-status.enum';
import { AppRevisionEntity } from '../../applications/entities/app-revision.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ScheduledJobEntity } from '../../applications/entities/scheduled-job.entity';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { WireGuardPeerEntity } from '../../infrastructure/networking/entities/wireguard-peer.entity';
import { objectKey, objectNames } from '../core/copy-objects.core';
import type {
  CopyDestination,
  DestinationWorld,
} from '../core/copy-remap.core';
import type { KnownBuild } from '../core/copy-versions.core';
import { instanceSlug } from '../core/stack-instance-names.core';
import {
  SnapshotRows,
  StackSnapshot,
  portsOf,
} from '../core/stack-snapshot.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackEntity } from '../entities/stack.entity';
import { instanceNotFound, stackNotFound } from '../stack-errors';

const LIVE = { deletedAt: IsNull() };
const BUILDS = 500;

/** Reads the rows a copy is worked out from. It changes nothing. */
@Injectable()
export class StackCopyReader {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  /** In one look at the database, so no row is from before a change another shows. */
  rows(stackId: string, instanceId?: string): Promise<SnapshotRows> {
    return this.db.transaction('REPEATABLE READ', (manager) =>
      this.read(manager, stackId, instanceId),
    );
  }

  private async read(
    manager: EntityManager,
    stackId: string,
    instanceId?: string,
  ): Promise<SnapshotRows> {
    const stack = await manager.findOne(StackEntity, {
      where: { id: stackId, ...LIVE },
    });
    if (!stack) throw stackNotFound();
    const instance = instanceId
      ? await manager.findOne(StackInstanceEntity, {
          where: { id: instanceId, stackId },
        })
      : null;
    if (instanceId && !instance) throw instanceNotFound();
    const apps = await manager.find(ApplicationEntity, {
      where: instance
        ? { stackInstanceId: instance.id, ...LIVE }
        : { stackId, stackInstanceId: IsNull(), ...LIVE },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    const ids = apps.map((a) => a.id);
    const [installs, attached, revisions, jobs, endpoints, sharedApps] =
      await Promise.all([
        this.some(
          manager,
          CatalogInstallEntity,
          apps.map(installIdOf),
          (id) => ({
            where: { id, ...LIVE },
            relations: { definition: true },
          }),
        ),
        this.some(
          manager,
          ApplicationServiceEntity,
          ids,
          (bbApplicationId) => ({
            where: { bbApplicationId, ...LIVE },
          }),
        ),
        this.some(
          manager,
          AppRevisionEntity,
          apps.map((a) => a.currentRevisionId),
          (id) => ({ where: { id } }),
        ),
        this.some(manager, ScheduledJobEntity, ids, (applicationId) => ({
          where: { applicationId },
          order: { name: 'ASC' },
        })),
        this.some(manager, AppEndpointEntity, ids, (applicationId) => ({
          where: { applicationId },
          order: { createdAt: 'ASC' },
        })),
        this.some(
          manager,
          ApplicationEntity,
          stack.sharedDependencies.map((d) => d.applicationId),
          (id) => ({ where: { id, ...LIVE } }),
        ),
      ]);
    return {
      stack,
      instance,
      apps,
      installs,
      attached,
      revisions,
      jobs,
      endpoints,
      sharedApps,
    };
  }

  /** Live applications anywhere in the installation; who may see them is asked by the caller. */
  applications(ids: string[]): Promise<ApplicationEntity[]> {
    return this.some(this.db.manager, ApplicationEntity, ids, (id) => ({
      where: { id, ...LIVE },
    }));
  }

  async builds(snapshot: StackSnapshot): Promise<KnownBuild[]> {
    return this.some(
      this.db.manager,
      AppBuildEntity,
      snapshot.components.map((c) => c.applicationId),
      (applicationId) => ({
        where: { applicationId, status: AppBuildStatus.COMPLETED },
        order: { createdAt: 'DESC' },
        take: BUILDS,
      }),
    );
  }

  /** What the names of a copy must not run into. */
  async world(
    snapshot: StackSnapshot,
    destination: CopyDestination,
  ): Promise<DestinationWorld> {
    const { manager } = this.db;
    const slugs = [...snapshot.components, ...snapshot.installs].map((c) =>
      instanceSlug(c.name, destination.code),
    );
    const hosts = Object.values(destination.addresses ?? {});
    const [apps, installs, onCluster, endpoints, chosen] = await Promise.all([
      // Deleted rows keep their slug, and it is unique among them all.
      this.some(manager, ApplicationEntity, slugs, (slug) => ({
        where: { slug },
        select: { id: true, slug: true },
      })),
      this.some(manager, CatalogInstallEntity, slugs, (slug) => ({
        where: { slug },
        select: { id: true, slug: true },
      })),
      manager.find(ApplicationEntity, {
        where: { clusterId: destination.clusterId, ...LIVE },
      }),
      this.some(manager, AppEndpointEntity, hosts, (fqdn) => ({
        where: { fqdn },
        relations: { application: true },
      })),
      this.some(
        manager,
        ApplicationEntity,
        (destination.dependencyChoices ?? []).map((c) => c.applicationId),
        (id) => ({
          where: {
            id,
            ...LIVE,
            projectId: In([snapshot.source.projectId, destination.projectId]),
          },
        }),
      ),
    ]);
    const near = onCluster.filter(
      (a) => a.k8sNamespace === destination.namespace,
    );
    const jobs = await this.some(
      manager,
      ScheduledJobEntity,
      near.map((a) => a.id),
      (applicationId) => ({ where: { applicationId } }),
    );
    return {
      slugs: new Set([...apps, ...installs].map((o) => o.slug)),
      objects: new Set(
        near.flatMap((app) =>
          objectNames(
            { ...app, pooled: !!app.pooler },
            jobs
              .filter((j) => j.applicationId === app.id)
              .map((j) => j.resourceName),
          ).map(objectKey),
        ),
      ),
      addresses: new Set(
        endpoints
          // An address passes from one instance to the next: whoever publishes it waits for that.
          .filter((e) => !e.application?.stackInstanceId)
          .map((e) => `${e.fqdn.toLowerCase()}${e.routePath}`),
      ),
      udpPorts: onCluster.filter((a) => a.udpPorts?.length),
      chosen: chosen.map((app) => ({
        id: app.id,
        name: app.name,
        slug: app.slug,
        namespace: app.k8sNamespace,
        clusterId: app.clusterId,
        ports: portsOf(app),
        temporary: !!app.stackInstanceId,
      })),
    };
  }

  /** Every application a copy could name by mistake: those of the clusters it comes from and goes to. */
  async others(
    snapshot: StackSnapshot,
    clusterIds: string[],
  ): Promise<ApplicationEntity[]> {
    const own = new Set(snapshot.names.apps.map((a) => a.id));
    const apps = await this.db.manager.find(ApplicationEntity, {
      where: { clusterId: In([...new Set(clusterIds)]), ...LIVE },
      select: {
        id: true,
        name: true,
        slug: true,
        k8sNamespace: true,
        // What decides who may read it.
        category: true,
        kind: true,
        clusterId: true,
        projectId: true,
        userId: true,
        tags: true,
      },
    });
    return apps.filter((a) => !own.has(a.id));
  }

  /** The servers of every cluster by any address or name Flui knows them by. */
  async servers(): Promise<string[]> {
    const { manager } = this.db;
    const [clusters, peers] = await Promise.all([
      manager.find(ClusterEntity, { relations: { nodes: true } }),
      manager.find(WireGuardPeerEntity, { select: { managementIp: true } }),
    ]);
    const byosHost = (metadata: unknown) =>
      (metadata as { byos?: { host?: string } } | null)?.byos?.host;
    return [
      ...new Set(
        [
          ...clusters.flatMap((c) => [
            c.masterIpAddress,
            c.masterPrivateIp,
            byosHost(c.metadata),
            ...(c.nodes ?? []).flatMap((n) => [
              n.ipAddress,
              n.privateIp,
              n.serverName,
              byosHost(n.metadata),
            ]),
          ]),
          ...peers.map((p) => p.managementIp),
        ].filter((address): address is string => !!address),
      ),
    ];
  }

  private async some<T extends object>(
    manager: EntityManager,
    entity: new () => T,
    ids: Array<string | null | undefined>,
    query: (ids: ReturnType<typeof In<string>>) => {
      where: FindOptionsWhere<any>;
      [option: string]: unknown;
    },
  ): Promise<T[]> {
    const present = [...new Set(ids.filter((id): id is string => !!id))];
    return present.length ? manager.find(entity, query(In(present))) : [];
  }
}
