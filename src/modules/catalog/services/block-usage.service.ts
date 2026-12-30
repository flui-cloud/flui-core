import { Injectable } from '@nestjs/common';
import { InjectEntityManager } from '@nestjs/typeorm';
import { EntityManager, In } from 'typeorm';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { isLeaving } from '../../applications/services/release-gate.core';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ScheduledJobEntity } from '../../applications/entities/scheduled-job.entity';
import { AttachedServiceRemoval } from '../../applications/interfaces/attached-services.port';
import { DbReplicationLinkEntity } from '../../db-lifecycle/entities/db-replication-link.entity';
import { DbReplicationStatus } from '../../db-lifecycle/enums/db-replication-status.enum';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { CatalogInstallRepository } from '../repositories/catalog-install.repository';
import { CatalogInstallEntity } from '../entities/catalog-install.entity';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { readsBlock } from '../utils/block-usage.core';

/** What is being removed, and so does not count as somebody still using a block. */
export interface Leaving {
  applicationIds?: string[];
  installId?: string;
}

/**
 * Who uses a block. Both empty means nobody does; anything that kept Flui from
 * looking is in `unsure`, and is no permission to remove it.
 */
export interface BlockUsage {
  users: string[];
  unsure: string[];
}

/** States in which an install may truly have created no application. */
const MAY_BE_EMPTY = new Set([
  CatalogInstallStatus.PENDING,
  CatalogInstallStatus.INSTALLING,
  CatalogInstallStatus.FAILED,
  CatalogInstallStatus.UNINSTALLING,
]);

const BEING_COPIED = [
  DbReplicationStatus.INIT,
  DbReplicationStatus.COPYING,
  DbReplicationStatus.STREAMING,
];

@Injectable()
export class BlockUsageService {
  constructor(
    private readonly applications: ApplicationsRepository,
    private readonly installs: CatalogInstallRepository,
    private readonly encryption: EncryptionService,
    @InjectEntityManager()
    private readonly records: EntityManager,
  ) {}

  /** The applications that would lose this block with what is leaving. */
  async usageOf(
    block: CatalogInstallEntity,
    leaving: Leaving = {},
  ): Promise<BlockUsage> {
    const blockApps = await this.applicationsOf(block);
    const own = new Set([
      ...(block.applicationIds ?? []),
      ...blockApps.map((app) => app.id),
    ]);
    const unsure: string[] = [];
    if (blockApps.length < own.size || !own.size) {
      if (!MAY_BE_EMPTY.has(block.status)) {
        unsure.push('Flui has no record of what runs behind it');
      }
      if (!blockApps.length) return { users: [], unsure };
    }

    unsure.push(...(await this.usedElsewhere([...own])));

    const gone = new Set(leaving.applicationIds ?? []);
    const stays = (app: ApplicationEntity) =>
      !own.has(app.id) &&
      !gone.has(app.id) &&
      app.status !== ApplicationStatus.DELETED &&
      (!leaving.installId ||
        app.metadata?.catalogInstallId !== leaving.installId);

    const names = new Set<string>();
    const neighbours: ApplicationEntity[] = [];
    // Moving an application changes its cluster and not its install's.
    for (const clusterId of new Set(blockApps.map((app) => app.clusterId))) {
      neighbours.push(...(await this.applications.findByClusterId(clusterId)));
    }
    const others = neighbours.filter(stays);
    const read = await this.readersOf(blockApps, others);
    read.users.forEach((name) => names.add(name));
    unsure.push(...read.unsure);

    // An install that chose to reuse the block says so, also while it is still
    // being set up and has no application to read yet.
    const staying = new Set(
      others.map((app) => app.metadata?.catalogInstallId as string | undefined),
    );
    for (const install of await this.installs.listByCluster(block.clusterId)) {
      if (install.id === leaving.installId || install.id === block.id) continue;
      const settingUp =
        install.status === CatalogInstallStatus.PENDING ||
        install.status === CatalogInstallStatus.INSTALLING;
      if (!settingUp && !staying.has(install.id)) continue;
      const reuses = (install.dependencyChoices ?? []).some(
        (c) => c.existingApplicationId && own.has(c.existingApplicationId),
      );
      if (reuses) names.add(install.displayName);
    }
    return { users: [...names], unsure };
  }

  /** What may use it from where Flui does not see. */
  private async usedElsewhere(own: string[]): Promise<string[]> {
    // Its address inside a cluster means nothing on another one. A public one
    // can be used from anywhere, also by what Flui does not run.
    const published = await this.records.find(AppEndpointEntity, {
      where: { applicationId: In(own) },
    });
    const copies = await this.records.find(DbReplicationLinkEntity, {
      where: [
        { srcAppId: In(own), status: In(BEING_COPIED) },
        { dstAppId: In(own), status: In(BEING_COPIED) },
      ],
    });
    return [
      ...published.map(
        ({ fqdn }) =>
          `it also answers at ${fqdn}, where something Flui does not see may use it`,
      ),
      ...(copies.length ? ['its data is being copied right now'] : []),
    ];
  }

  /** Those whose settings read it, and what could not be told of the others. */
  private async readersOf(
    blockApps: ApplicationEntity[],
    others: ApplicationEntity[],
  ): Promise<BlockUsage> {
    const users: string[] = [];
    const unsure: string[] = [];
    const schedules = others.length
      ? await this.records.find(ScheduledJobEntity, {
          where: { applicationId: In(others.map((app) => app.id)) },
        })
      : [];
    for (const app of others) {
      const scheduled = schedules
        .filter((job) => job.applicationId === app.id)
        .map((job) => job.command);
      const readings = new Set(
        blockApps.map((b) =>
          readsBlock({ ...app, scheduled }, b, (value) =>
            this.encryption.decrypt(value),
          ),
        ),
      );
      if (readings.has('yes')) {
        // Its deletion can still be stopped, or have been left half way.
        if (isLeaving(app.status)) {
          unsure.push(`${app.name} uses it and is not deleted yet`);
        } else users.push(app.name);
      } else if (readings.has('mentioned')) {
        unsure.push(
          `${app.name} mentions it without an address Flui recognises`,
        );
      } else if (readings.has('unread')) {
        unsure.push(`a secret value of ${app.name} could not be read`);
      }
    }
    return { users, unsure };
  }

  /** The databases and services installed only for this install, which go with it. */
  async dependenciesOf(
    install: CatalogInstallEntity,
    leaving?: Leaving,
  ): Promise<AttachedServiceRemoval[]> {
    const out: AttachedServiceRemoval[] = [];
    for (const id of install.dependencyInstallIds ?? []) {
      const dependency = await this.installs.findById(id);
      if (!dependency) {
        const [app] = await this.applications.findByCatalogInstall(id);
        if (app) out.push(notOnRecord(id, app));
        continue;
      }
      const { users, unsure } = await this.usageOf(dependency, {
        ...leaving,
        installId: install.id,
      });
      out.push({
        id,
        name: dependency.displayName,
        block: dependency.definition?.slug ?? dependency.displayName,
        catalogInstallId: id,
        bbApplicationId:
          dependency.applicationIds?.[0] ??
          (await this.applicationsOf(dependency))[0]?.id ??
          null,
        keptFor: users,
        unsure,
      });
    }
    return out;
  }

  private async applicationsOf(
    block: CatalogInstallEntity,
  ): Promise<ApplicationEntity[]> {
    const found = [
      ...(await this.applications.findByIdsLite(block.applicationIds ?? [])),
      ...(await this.applications.findByCatalogInstall(block.id)),
    ];
    return [...new Map(found.map((app) => [app.id, app])).values()];
  }
}

/** A service that still runs while the install it came from is gone: nothing says how to remove it. */
export function notOnRecord(
  installId: string | null,
  app: Pick<ApplicationEntity, 'id' | 'name'>,
  known: Partial<AttachedServiceRemoval> = {},
): AttachedServiceRemoval {
  return {
    id: installId ?? app.id,
    name: app.name,
    block: app.name,
    ...known,
    catalogInstallId: installId,
    bbApplicationId: app.id,
    keptFor: [],
    unsure: ['Flui has no record of how it was installed'],
  };
}
