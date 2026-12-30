import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  ScheduledJobEntity,
  ScheduledJobOrigin,
} from '../../applications/entities/scheduled-job.entity';
import { withHeldStorage } from '../../applications/utils/guest-runtime';
import {
  ApplicationServiceEntity,
  AttachedServiceStatus,
} from '../../attached-services/entities/application-service.entity';
import { RestorePlacementService } from '../../backups/services/restore-placement.service';
import { CatalogAppDefinitionEntity } from '../../catalog/entities/catalog-app-definition.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import type { CopyDestination } from '../core/copy-remap.core';
import type { CopiedStack } from '../core/copy-settle.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { CannotGoOnError } from './executor-errors';

/**
 * Which stack or instance the copy is, and whose. A permanent copy belongs to
 * whoever asked for it; what an instance is made of stays with the owners of
 * the source, and `userId` is only for what has none.
 */
export interface CopyOwner {
  stackInstanceId?: string;
  stackId?: string;
  userId: string | null;
  email?: string;
  /** The disk it may use has a limit that must hold, so its volumes go where one does. */
  diskMustHold?: boolean;
}

export interface CopyRows {
  applications: ApplicationEntity[];
  installs: CatalogInstallEntity[];
}

/** Records everything a copy is made of in one go: it is all there, or none of it. */
@Injectable()
export class CopyRowsService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly placement: RestorePlacementService,
  ) {}

  async of(
    where: { stackInstanceId: string } | { stackId: string },
    manager: EntityManager = this.db.manager,
  ): Promise<CopyRows> {
    const live = { where: { ...where, deletedAt: IsNull() } };
    const [applications, installs] = await Promise.all([
      manager.find(ApplicationEntity, live),
      manager.find(CatalogInstallEntity, live),
    ]);
    return { applications, installs };
  }

  /** All of an instance is recorded at once, so one row is enough, even of something deleted since. */
  async wereSaved(stackInstanceId: string): Promise<boolean> {
    const one = await this.db.manager.findOne(ApplicationEntity, {
      where: { stackInstanceId },
      select: { id: true },
    });
    return !!one;
  }

  /** `claim` runs in the same transaction and throws when the copy may not be written any more. */
  async save(
    snapshot: StackSnapshot,
    copied: CopiedStack,
    destination: CopyDestination,
    owner: CopyOwner,
    claim: (manager: EntityManager) => Promise<void>,
  ): Promise<void> {
    const mayUseMaster =
      copied.components.some((c) => c.application.allowMasterPlacement) &&
      (await this.placement.mayUseMaster(destination.clusterId, owner.userId));
    await this.db.transaction(async (manager) => {
      await claim(manager);
      const place = {
        stackInstanceId: owner.stackInstanceId ?? null,
        stackId: owner.stackId ?? null,
      };
      const sources = await this.sourcesOf(manager, snapshot);
      // Images are downloaded with the access of whoever an application is of,
      // and nobody but who asks for a copy chose to take theirs to its cluster.
      const askers =
        !!owner.stackId || destination.clusterId !== snapshot.source.clusterId;
      const ownerOf = (source?: { userId?: string | null }) =>
        (askers ? null : source?.userId) ?? owner.userId;
      await manager.save(
        ApplicationEntity,
        copied.components.map(({ application, sourceApplicationId }) => ({
          ...application,
          ...place,
          allowMasterPlacement:
            application.allowMasterPlacement && mayUseMaster,
          userId: ownerOf(sources.applications.get(sourceApplicationId)),
          volumes: owner.diskMustHold
            ? withHeldStorage(application.volumes ?? [])
            : application.volumes,
        })) as ApplicationEntity[],
      );
      await manager.save(
        CatalogInstallEntity,
        copied.installs.map((install) => {
          const source = sources.installs.get(install.sourceInstallId);
          if (!sources.definitions.has(install.definitionId)) {
            throw new CannotGoOnError(
              'The version of the catalog it was installed from no longer exists.',
              install.componentName,
            );
          }
          return {
            id: install.id,
            catalogAppDefinitionId: install.definitionId,
            clusterId: destination.clusterId,
            projectId: destination.projectId,
            ...place,
            userId: ownerOf(source) ?? undefined,
            userEmail: owner.stackId ? owner.email : source?.userEmail,
            componentName: install.componentName,
            displayName: install.displayName,
            slug: install.slug,
            status: CatalogInstallStatus.INSTALLING,
            applicationIds: install.applicationIds,
            options: install.options,
            authMode: install.authMode ?? undefined,
            requestedExposure: (install.exposure ?? undefined) as 'internal',
            skipEndpoint: true,
            restored: snapshot.installs.find(
              (i) => i.id === install.sourceInstallId,
            )?.restored,
          };
        }) as CatalogInstallEntity[],
      );
      await manager.save(
        ApplicationServiceEntity,
        copied.components.flatMap(({ application, attachedTo, component }) => {
          const install = component.source.install;
          return attachedTo && install
            ? [
                {
                  applicationId: attachedTo.applicationId,
                  name: attachedTo.service,
                  block: snapshot.installs.find((i) => i.id === install)
                    .definition.slug,
                  catalogInstallId: copied.installs.find(
                    (i) => i.sourceInstallId === install,
                  ).id,
                  bbApplicationId: application.id,
                  status: AttachedServiceStatus.READY,
                },
              ]
            : [];
        }) as ApplicationServiceEntity[],
      );
      await manager.save(
        ScheduledJobEntity,
        copied.components.flatMap(({ application, jobs }) =>
          jobs.map((job) => ({
            applicationId: application.id,
            name: job.name,
            resourceName: job.resourceName,
            schedule: job.schedule,
            command: job.command,
            timezone: job.timezone,
            concurrencyPolicy: job.concurrencyPolicy,
            enabled: false,
            origin: job.origin as ScheduledJobOrigin,
          })),
        ) as ScheduledJobEntity[],
      );
    });
  }

  private async sourcesOf(manager: EntityManager, snapshot: StackSnapshot) {
    const installs = snapshot.installs.map((i) => i.id);
    const definitions = snapshot.installs.map((i) => i.definition.id);
    const [apps, from, versions] = await Promise.all([
      manager.find(ApplicationEntity, {
        where: { id: In(snapshot.components.map((c) => c.applicationId)) },
      }),
      installs.length
        ? manager.find(CatalogInstallEntity, { where: { id: In(installs) } })
        : ([] as CatalogInstallEntity[]),
      definitions.length
        ? manager.find(CatalogAppDefinitionEntity, {
            where: { id: In(definitions) },
            select: { id: true },
          })
        : ([] as CatalogAppDefinitionEntity[]),
    ]);
    return {
      applications: new Map(apps.map((a) => [a.id, a])),
      installs: new Map(from.map((i) => [i.id, i])),
      definitions: new Set(versions.map((d) => d.id)),
    };
  }
}
