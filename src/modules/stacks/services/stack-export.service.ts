import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { toComponentName } from '../core/stack-components.core';
import {
  StackManifestComponent,
  StackManifestDependency,
  parseStackManifest,
  writeStackManifest,
} from '../core/stack-manifest.core';
import { StackManifestResponseDto } from '../dto/stack-manifest.dto';
import {
  StackComponentResponseDto,
  StackDetailResponseDto,
} from '../dto/stack-response.dto';
import { SharedDependencyOnCopy } from '../entities/stack.entity';
import { cannotExport } from '../stack-errors';
import { readableCalled } from './stack-view.util';
import { StackCatalogSourceService } from './stack-catalog-source.service';
import { StackRepositorySourceService } from './stack-repository-source.service';
import { DescribedComponent, reasonOf } from './stack-source';
import { StacksService } from './stacks.service';

/** A stack as a file. */
@Injectable()
export class StackExportService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    @InjectRepository(ApplicationServiceEntity)
    private readonly attached: Repository<ApplicationServiceEntity>,
    private readonly access: ApplicationAccessService,
    private readonly stacks: StacksService,
    private readonly repositories: StackRepositorySourceService,
    private readonly catalog: StackCatalogSourceService,
  ) {}

  async export(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ): Promise<StackManifestResponseDto> {
    const stack = await this.stacks.get(user, projectId, stackId);
    if (stack.partial) {
      throw new ForbiddenException(
        'You cannot read every application of this stack, so its file would be missing some.',
      );
    }
    if (stack.saved) await this.assertNoneArriving(stack);
    const ids = stack.components.flatMap((c) =>
      c.applications.map((a) => a.id),
    );
    const apps = new Map(
      (await this.apps.find({ where: { id: In(ids) } })).map((a) => [a.id, a]),
    );
    const owned = await this.attached.find({
      where: { bbApplicationId: In(ids), deletedAt: IsNull() },
    });
    const components: StackManifestComponent[] = [];
    const notes: string[] = [];
    for (const component of stack.components) {
      const own = component.applications.map((a) => apps.get(a.id)!);
      const service = owned.find((s) =>
        own.some((a) => a.id === s.bbApplicationId),
      );
      const owner =
        service &&
        stack.components.find((c) =>
          c.applications.some((a) => a.id === service.applicationId),
        );
      if (owner) {
        components.push({
          name: component.name,
          partOf: { component: owner.name, service: service.name },
        });
        continue;
      }
      const described = await this.describe(component, own);
      components.push({ name: component.name, ...described.component });
      notes.push(...described.notes);
    }
    const shared = await this.sharedOf(user, stack);
    const text = writeStackManifest({
      kind: 'Stack',
      apiVersion: 'flui.cloud/v1beta1',
      metadata: { name: stack.name },
      components,
      ...(shared.length ? { sharedDependencies: shared } : {}),
    });
    try {
      parseStackManifest(text);
    } catch (error) {
      throw cannotExport(
        `This stack does not fit in a file. ${reasonOf(error)}`,
      );
    }
    return {
      fileName: `${toComponentName(stack.name)}.stack.yaml`,
      manifest: text,
      notes,
    };
  }

  private async describe(
    component: StackComponentResponseDto,
    apps: ApplicationEntity[],
  ): Promise<DescribedComponent> {
    if (component.catalogInstallId) {
      const install = await this.installs.findOne({
        where: { id: component.catalogInstallId },
      });
      return this.catalog.describe(install!, apps);
    }
    const [app] = apps;
    if (app.sourceType !== ApplicationSourceType.GIT_BUILD) {
      throw cannotExport(
        `"${app.name}" comes neither from a repository nor from the catalog, so a stack file has nothing to point at. Take it out of the stack to export the rest.`,
      );
    }
    return this.repositories.describe(app);
  }

  /** An install with no application yet is in no list of components. */
  private async assertNoneArriving(
    stack: StackDetailResponseDto,
  ): Promise<void> {
    const listed = new Set(stack.components.map((c) => c.catalogInstallId));
    const installs = await this.installs.find({
      where: {
        stackId: stack.id,
        status: Not(CatalogInstallStatus.UNINSTALLED),
        deletedAt: IsNull(),
      },
    });
    const missing = installs.find((i) => !listed.has(i.id));
    if (missing) {
      throw cannotExport(
        `"${missing.displayName}" is not installed yet. Export the stack when it is, or remove it.`,
      );
    }
  }

  private async sharedOf(
    user: AuthenticatedUser,
    stack: StackDetailResponseDto,
  ): Promise<StackManifestDependency[]> {
    const lost = stack.sharedDependencies.find((d) => d.unavailable);
    if (lost) {
      throw cannotExport(
        `The shared dependency "${lost.name}" was deleted, or you cannot read it. Remove it from the stack or point it at another application.`,
      );
    }
    const shared: StackManifestDependency[] = [];
    for (const { name, address, applicationId, onCopy } of [
      ...stack.sharedDependencies,
    ].sort((a, b) => a.name.localeCompare(b.name))) {
      shared.push({
        name,
        ...(applicationId
          ? { application: await this.nameOf(user, applicationId) }
          : { address: address! }),
        ...(onCopy === SharedDependencyOnCopy.ASK ? { onCopy: 'ask' } : {}),
      });
    }
    return shared;
  }

  /** Its name, or its short name when others the caller sees are called the same. */
  private async nameOf(user: AuthenticatedUser, id: string): Promise<string> {
    const app = await this.apps.findOne({ where: { id } });
    const alike = await readableCalled(this.apps, this.access, user, app!.name);
    return alike.length > 1 ? app!.slug : app!.name;
  }
}
