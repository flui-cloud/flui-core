import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationStatus } from '../applications/enums/application-status.enum';
import { resumesByItself } from '../applications/utils/removal-pass';
import { APP_ID_LABEL } from '../applications/utils/app-remains';
import { POOLER_OF_LABEL } from '../applications/utils/db-pooler.core';
import { POOLER_SWEEP_KINDS } from '../applications/utils/pooler-sweep';
import { ApplicationServiceEntity } from '../attached-services/entities/application-service.entity';
import { CatalogInstallEntity } from '../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../catalog/enums/catalog-install-status.enum';
import { BlockUsageService } from '../catalog/services/block-usage.service';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import {
  beingDestroyed,
  beyondReach,
} from '../infrastructure/clusters/utils/cluster-lifecycle.util';
import {
  InfrastructureOperationEntity,
  OperationType,
} from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { ProjectEntity } from '../projects/entities/project.entity';
import { SandboxTenantEntity } from '../sandbox/entities/sandbox-tenant.entity';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { describeError } from '../shared/utils/error.util';
import {
  ClusterLeftoversDto,
  LeftoverDto,
  LeftoversDto,
} from './leftovers.dto';
import {
  APPLICATION_KINDS,
  LiveObject,
  LiveSpace,
  OpenRemoval,
  OwnedService,
  applicationLeftovers,
  installLeftovers,
  ownerOf,
  copySpaceLeftovers,
  projectLeftovers,
  serviceLeftovers,
  stoppedRemovals,
} from './leftovers.core';

/**
 * What deletions left behind, on the clusters and in Flui's own records.
 *
 * It only reads. A leftover can be somebody's data, so what happens to it is a
 * person's decision, taken elsewhere. Volumes without any label are the
 * business of the abandoned volumes listing, not of this one.
 */
@Injectable()
export class LeftoversService {
  private readonly logger = new Logger(LeftoversService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(ProjectEntity)
    private readonly projects: Repository<ProjectEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    @InjectRepository(ApplicationServiceEntity)
    private readonly services: Repository<ApplicationServiceEntity>,
    @InjectRepository(SandboxTenantEntity)
    private readonly tenants: Repository<SandboxTenantEntity>,
    private readonly kubernetes: KubernetesService,
    private readonly encryption: EncryptionService,
    private readonly blockUsage: BlockUsageService,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
  ) {}

  async list(clusterId?: string): Promise<LeftoversDto> {
    const clusters = await this.clusters.find({
      where: { deletedAt: IsNull(), ...(clusterId ? { id: clusterId } : {}) },
    });
    const existing = clusters.filter((cluster) => !beingDestroyed(cluster));
    if (clusterId && !existing.length) {
      throw new NotFoundException(`Cluster ${clusterId} not found`);
    }
    return {
      clusters: await Promise.all(
        existing.map((cluster) => this.ofCluster(cluster)),
      ),
    };
  }

  private async ofCluster(
    cluster: ClusterEntity,
  ): Promise<ClusterLeftoversDto> {
    const now = new Date();
    const guestSpaces = new Set(
      (
        await this.tenants.find({
          where: { clusterId: cluster.id },
          select: { id: true, namespace: true },
        })
      ).map((tenant) => tenant.namespace),
    );
    const recorded = await this.fromRecords(cluster.id, guestSpaces, now);
    const base = { clusterId: cluster.id, clusterName: cluster.name };
    if (beyondReach(cluster) || !cluster.kubeconfigEncrypted) {
      return {
        ...base,
        verified: false,
        note: 'Not verified: Flui has no way to read this cluster.',
        leftovers: recorded,
      };
    }
    try {
      return {
        ...base,
        verified: true,
        leftovers: [
          ...(await this.fromCluster(
            this.encryption.decrypt(cluster.kubeconfigEncrypted),
            guestSpaces,
            now,
          )),
          ...recorded,
        ],
      };
    } catch (err) {
      this.logger.warn(
        `leftovers of cluster ${cluster.id} not verified: ${describeError(err)}`,
      );
      return {
        ...base,
        verified: false,
        note: 'Not verified: this cluster did not answer. Try again when it is back.',
        leftovers: recorded,
      };
    }
  }

  private async fromCluster(
    kubeconfig: string,
    guestSpaces: Set<string>,
    now: Date,
  ): Promise<LeftoverDto[]> {
    const spaces: LiveSpace[] = (
      await this.kubernetes.listResourcesOrThrow(kubeconfig, 'Namespace', '')
    ).map((item) => ({
      name: item.metadata.name,
      labels: item.metadata.labels ?? {},
      createdAt: item.metadata.creationTimestamp,
    }));
    const objects: LiveObject[] = [
      ...(await this.labelled(kubeconfig, APPLICATION_KINDS, APP_ID_LABEL)),
      ...(await this.labelled(kubeconfig, POOLER_SWEEP_KINDS, POOLER_OF_LABEL)),
    ];
    const owners = [
      ...new Set(objects.map((o) => ownerOf(o.labels)).filter(isUuid)),
    ];
    const known = owners.length
      ? await this.applications.find({
          where: { id: In(owners) },
          select: {
            id: true,
            name: true,
            status: true,
            deletedAt: true,
            systemProtected: true,
          },
        })
      : [];
    const projects = await this.projects.find({ select: { id: true } });
    const spacesLeft = projectLeftovers(
      spaces,
      new Set(projects.map((project) => project.id)),
      guestSpaces,
      now,
    );
    for (const left of spacesLeft) {
      const volumes = await this.kubernetes.listResourcesOrThrow(
        kubeconfig,
        'PersistentVolumeClaim',
        '',
        left.space,
      );
      left.holdsData = volumes.length > 0;
    }
    return [
      ...applicationLeftovers(
        objects,
        spaces,
        new Map(known.map((app) => [app.id, app])),
        guestSpaces,
        now,
      ),
      ...spacesLeft,
      ...copySpaceLeftovers(spaces, now),
    ];
  }

  private async labelled(
    kubeconfig: string,
    kinds: readonly string[],
    label: string,
  ): Promise<LiveObject[]> {
    const found: LiveObject[] = [];
    for (const kind of kinds) {
      const items = await this.kubernetes.listResourcesOrThrow(
        kubeconfig,
        kind,
        label,
      );
      for (const item of items) {
        // Going already: Kubernetes only waits for something to let go of it.
        if (item.metadata.deletionTimestamp) continue;
        found.push({
          kind,
          name: item.metadata.name,
          namespace: item.metadata.namespace,
          labels: item.metadata.labels ?? {},
          createdAt: item.metadata.creationTimestamp,
        });
      }
    }
    return found;
  }

  private async fromRecords(
    clusterId: string,
    guestSpaces: Set<string>,
    now: Date,
  ): Promise<LeftoverDto[]> {
    const applications = (
      await this.applications.find({
        where: { clusterId },
        select: {
          id: true,
          name: true,
          status: true,
          deletedAt: true,
          systemProtected: true,
          k8sNamespace: true,
          updatedAt: true,
        },
      })
    ).filter((app) => !guestSpaces.has(app.k8sNamespace));
    const byId = new Map(applications.map((app) => [app.id, app]));
    const installs = await this.installs.find({
      where: { clusterId },
      relations: { definition: true },
    });
    const components = (install: CatalogInstallEntity) =>
      (install.applicationIds ?? [])
        .map((id) => byId.get(id))
        .filter((app) => !!app);
    // An install without a deletion date was marked by an older version.
    const goneAt = (install: CatalogInstallEntity) =>
      install.deletedAt ??
      (install.status === CatalogInstallStatus.UNINSTALLED
        ? install.updatedAt
        : null);

    return [
      ...serviceLeftovers(
        await this.ownedServices(installs, goneAt, guestSpaces),
        now,
      ),
      ...installLeftovers(
        installs.map((install) => ({
          id: install.id,
          displayName: install.displayName,
          goneAt: goneAt(install),
          components: components(install),
        })),
        now,
      ),
      ...stoppedRemovals(
        await this.openRemovals([
          ...applications
            .filter(
              (app) =>
                !app.deletedAt && app.status === ApplicationStatus.DELETING,
            )
            .map((app) => ({
              id: app.id,
              name: app.name,
              parts: [],
              markedAt: app.updatedAt,
            })),
          ...installs
            .filter(
              (install) =>
                !install.deletedAt &&
                install.status === CatalogInstallStatus.UNINSTALLING,
            )
            .map((install) => ({
              id: install.id,
              name: install.displayName,
              parts: components(install).map((app) => app.name),
              markedAt: install.updatedAt,
            })),
        ]),
        now,
      ),
    ];
  }

  private async openRemovals(
    marked: Array<Pick<OpenRemoval, 'id' | 'name' | 'parts' | 'markedAt'>>,
  ): Promise<OpenRemoval[]> {
    if (!marked.length) return [];
    const operations = await this.operations.find({
      where: {
        resourceId: In(marked.map((row) => row.id)),
        operationType: In([
          OperationType.DELETE_APPLICATION,
          OperationType.UNINSTALL_CATALOG_APP,
        ]),
      },
      order: { createdAt: 'DESC' },
    });
    return marked.map((row) => {
      const last = operations.find((op) => op.resourceId === row.id);
      return {
        ...row,
        lastTouchedAt: last?.updatedAt ?? last?.createdAt ?? null,
        goesOnByItself: resumesByItself(last),
      };
    });
  }

  /** Every live service that was set up for something that is gone. */
  private async ownedServices(
    installs: CatalogInstallEntity[],
    goneAt: (install: CatalogInstallEntity) => Date | null,
    guestSpaces: Set<string>,
  ): Promise<OwnedService[]> {
    const alive = new Map(
      installs.filter((i) => !goneAt(i)).map((i) => [i.id, i]),
    );
    if (!alive.size) return [];

    const owned = new Map<
      string,
      Pick<OwnedService, 'owner' | 'ownerGoneAt'>
    >();
    for (const install of installs) {
      const gone = goneAt(install);
      if (!gone) continue;
      for (const id of install.dependencyInstallIds ?? []) {
        if (alive.has(id)) {
          owned.set(id, { owner: install.displayName, ownerGoneAt: gone });
        }
      }
    }
    const rows = await this.services.find({
      where: { catalogInstallId: In([...alive.keys()]) },
      withDeleted: true,
    });
    const owners = rows.length
      ? await this.applications.find({
          where: { id: In([...new Set(rows.map((r) => r.applicationId))]) },
          select: { id: true, name: true, deletedAt: true, k8sNamespace: true },
        })
      : [];
    const ownerOfRow = new Map(owners.map((app) => [app.id, app]));
    for (const row of rows) {
      const owner = ownerOfRow.get(row.applicationId);
      if (owner && !owner.deletedAt) continue;
      if (owner && guestSpaces.has(owner.k8sNamespace)) continue;
      owned.set(row.catalogInstallId, {
        owner: owner?.name ?? row.name,
        ownerGoneAt: owner?.deletedAt ?? row.updatedAt,
      });
    }

    const services: OwnedService[] = [];
    for (const [id, owner] of owned) {
      const install = alive.get(id);
      const { users, unsure } = await this.blockUsage.usageOf(install);
      services.push({
        ...owner,
        installId: id,
        name: install.displayName,
        block: install.definition?.slug ?? install.displayName,
        status: install.status,
        usedBy: users,
        unsure,
      });
    }
    return services;
  }
}

/** A label is written by whoever wrote the object, and the column only takes ids. */
function isUuid(value: string | undefined): value is string {
  return !!value && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}
