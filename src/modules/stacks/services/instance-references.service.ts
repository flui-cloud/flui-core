import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, IsNull } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { ApplicationEnvVar } from '../../applications/interfaces/source-config.interface';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import {
  InstanceSurroundings,
  serviceValueInInstance,
  sharedApplicationIds,
} from '../core/instance-references.core';
import {
  InstancePlace,
  placeOf,
  sameSpace,
} from '../core/stack-instance-names.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackEntity } from '../entities/stack.entity';
import { assertSameSpace, instanceNotFound } from '../stack-errors';

/** Reads what the names written in a manifest mean inside a temporary instance. */
@Injectable()
export class InstanceReferencesService {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  async around(stackInstanceId: string): Promise<InstanceSurroundings> {
    const { manager } = this.db;
    const instance = await manager.findOne(StackInstanceEntity, {
      where: { id: stackInstanceId },
    });
    if (!instance) throw instanceNotFound();
    const live = { deletedAt: IsNull() };
    const [stack, running, source] = await Promise.all([
      instance.stackId
        ? manager.findOne(StackEntity, { where: { id: instance.stackId } })
        : null,
      manager.find(ApplicationEntity, { where: { stackInstanceId, ...live } }),
      instance.stackId
        ? manager.find(ApplicationEntity, {
            where: {
              stackId: instance.stackId,
              stackInstanceId: IsNull(),
              ...live,
            },
          })
        : [],
    ]);
    const shared = stack?.sharedDependencies ?? [];
    const sharedIds = [...shared, ...(instance.dependencyChoices ?? [])]
      .map((d) => d.applicationId)
      .filter((id): id is string => !!id);
    const [attached, sharedApps] = await Promise.all([
      source.length
        ? manager.find(ApplicationServiceEntity, {
            where: { applicationId: In(source.map((a) => a.id)), ...live },
          })
        : [],
      sharedIds.length
        ? manager.find(ApplicationEntity, {
            where: { id: In(sharedIds), ...live },
          })
        : [],
    ]);
    return { instance, running, source, attached, shared, sharedApps };
  }

  /**
   * An install used by its id, as the identity service that signs users in is.
   * From an instance it may be outside only when the stack shares it.
   */
  async assertMayUseInstall(
    user: { stackInstanceId?: string | null } | undefined,
    installId: string,
  ): Promise<void> {
    const install = await this.db.manager.findOne(CatalogInstallEntity, {
      where: { id: installId, deletedAt: IsNull() },
    });
    if (!install || sameSpace(install, user)) return;
    if (user?.stackInstanceId && !install.stackInstanceId) {
      const world = await this.around(user.stackInstanceId);
      const shared = sharedApplicationIds(world);
      if (
        world.sharedApps.some(
          (a) =>
            shared.has(a.id) &&
            installIdOf(a as ApplicationEntity) === installId,
        )
      ) {
        return;
      }
    }
    assertSameSpace(
      {
        name: install.displayName,
        stackInstanceId: install.stackInstanceId,
      },
      user,
    );
  }

  /** The variables of an application of an instance, with every address as it is now. */
  async settle(
    app: ApplicationEntity,
  ): Promise<{ env: ApplicationEnvVar[]; changed: boolean }> {
    const env = app.env ?? [];
    const place: InstancePlace | undefined = placeOf(app);
    if (!place || !env.some((e) => e.serviceRef)) {
      return { env, changed: false };
    }
    const world = await this.around(place.stackInstanceId);
    let changed = false;
    const settled = env.map((e) => {
      if (!e.serviceRef) return e;
      const value = serviceValueInInstance(world, e.serviceRef, place);
      if (value === e.value) return e;
      changed = true;
      return { ...e, value };
    });
    return { env: settled, changed };
  }
}
