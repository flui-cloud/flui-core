import { Injectable } from '@nestjs/common';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { CatalogAppDefinitionEntity } from '../../catalog/entities/catalog-app-definition.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogAppType } from '../../catalog/enums/catalog-app-type.enum';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import {
  CatalogEnvVar,
  CatalogUserInputPrompt,
} from '../../catalog/interfaces/catalog-manifest.interface';
import { CatalogAppDefinitionRepository } from '../../catalog/repositories/catalog-app-definition.repository';
import { CatalogInstallerService } from '../../catalog/services/catalog-installer.service';
import { CatalogService } from '../../catalog/services/catalog.service';
import { catalogExposure } from '../../catalog/utils/catalog-exposure.util';
import {
  declaredOptions,
  isOptionOn,
} from '../../catalog/utils/catalog-options.util';
import {
  StackCatalogSource,
  StackManifestComponent,
} from '../core/stack-manifest.core';
import { catalogExportNotes } from '../core/catalog-export-notes.core';
import { StackImportAction } from '../dto/stack-manifest.dto';
import { cannotExport } from '../stack-errors';
import {
  DescribedComponent,
  ImportTarget,
  PlannedComponent,
  reasonOf,
  unusedValues,
} from './stack-source';

/** Components that are an install from the catalog. */
@Injectable()
export class StackCatalogSourceService {
  constructor(
    private readonly definitions: CatalogAppDefinitionRepository,
    private readonly catalog: CatalogService,
    private readonly installer: CatalogInstallerService,
  ) {}

  async describe(
    install: CatalogInstallEntity,
    apps: ApplicationEntity[],
  ): Promise<DescribedComponent> {
    const { displayName } = install;
    const definition = await this.definitions.findById(
      install.catalogAppDefinitionId,
    );
    if (!definition) {
      throw cannotExport(`Flui does not know what "${displayName}" is.`);
    }
    if (needsAnother(definition)) {
      throw cannotExport(
        `"${displayName}" runs on another application chosen when it was installed, and a stack file cannot say which yet. Take it out of the stack to export the rest.`,
      );
    }
    if (install.restored?.component) {
      throw cannotExport(
        `"${displayName}" is only the database of "${definition.name}", restored from a backup, and a stack file can only name the whole application. Take it out of the stack to export the rest.`,
      );
    }
    const { spec } = definition.manifest;
    const options = Object.fromEntries(
      declaredOptions(spec)
        .filter(
          (o) =>
            isOptionOn(spec, install.options, o.key) !== (o.default ?? false),
        )
        .map((o) => [o.key, isOptionOn(spec, install.options, o.key)]),
    );
    const { manifest, privatizable } = catalogExposure(
      spec as never,
      definition.appType,
    );
    const madePrivate =
      privatizable &&
      manifest === 'public' &&
      apps.some((a) => a.exposure === 'internal');
    const prompts = promptsOf(definition, install.options);
    const variables = [
      ...new Set([
        ...[...prompts]
          .filter(
            ([name, prompt]) =>
              prompt.default === undefined ||
              (install.userInputs?.[name] ?? prompt.default) !== prompt.default,
          )
          .map(([name]) => name),
        ...Object.keys(install.envOverrides ?? {}),
      ]),
    ].sort((a, b) => a.localeCompare(b));
    return {
      component: {
        catalog: {
          slug: definition.slug,
          version: definition.version,
          ...(Object.keys(options).length ? { options } : {}),
          ...(install.authMode
            ? { authMode: install.authMode as StackCatalogSource['authMode'] }
            : {}),
        },
        ...(madePrivate ? { exposure: 'internal' as const } : {}),
        ...(variables.length ? { variables } : {}),
      },
      notes: catalogExportNotes(install, apps, definition, variables),
    };
  }

  async plan(
    target: ImportTarget,
    component: StackManifestComponent,
    given: Record<string, string>,
    /** The install of that name the stack already has. */
    member: { install: CatalogInstallEntity; apps: ApplicationEntity[] } | null,
  ): Promise<PlannedComponent> {
    const { slug, version, options, authMode } = component.catalog!;
    const source = `${slug}${version ? ` ${version}` : ''} from the catalog`;
    const blocked = (message: string, missing?: string[]) => ({
      source,
      action: StackImportAction.BLOCKED,
      message,
      missing,
    });

    if (member) {
      const there = await this.alreadyThere(
        source,
        slug,
        component.name,
        member,
      );
      if (there.action !== StackImportAction.EXISTS) return there;
      const said = [there.message, unusedValues(given)].filter((m) => !!m);
      return { ...there, message: said.join(' ') || undefined };
    }

    const { user, clusterId } = target;
    let definition: CatalogAppDefinitionEntity;
    try {
      definition = await this.catalog.findPublishedBySlug(slug, user.userId);
    } catch (error) {
      return blocked(reasonOf(error));
    }
    if (version && definition.version !== version) {
      return blocked(
        `The file asks for version ${version} and the catalog here has ${definition.version}. Write ${definition.version} in the file to install that one.`,
      );
    }
    if (needsAnother(definition)) {
      return blocked(
        `"${slug}" runs on another application, and a stack file cannot say which yet. Install it from the catalog and add it to the stack.`,
      );
    }

    const prompts = promptsOf(definition, options);
    const editable = new Set(
      envOf(definition, options)
        .filter((e) => e.userEditable)
        .map((e) => e.name),
    );
    const listed = component.variables ?? [];
    const unknown = listed.filter((v) => !prompts.has(v) && !editable.has(v));
    if (unknown.length) {
      return blocked(
        `"${slug}" has no variable to set called ${unknown.join(', ')}.`,
      );
    }
    const needed = new Set([
      ...listed,
      ...[...prompts]
        .filter(([, prompt]) => prompt.default === undefined)
        .map(([name]) => name),
    ]);
    const missing = [...needed].filter((v) => given[v] === undefined);
    if (missing.length) {
      return blocked(`It needs a value for ${missing.join(', ')}.`, missing);
    }

    const pick = (own: (name: string) => boolean) =>
      Object.fromEntries(Object.entries(given).filter(([name]) => own(name)));
    const dto = {
      clusterId,
      projectId: target.projectId,
      displayName: component.name,
      options,
      authMode,
      exposure: component.exposure,
      allowMasterPlacement: target.allowMasterPlacement,
      userInputs: pick((name) => prompts.has(name)),
      envOverrides: pick((name) => !prompts.has(name)),
    };
    try {
      await this.installer.preflight(slug, dto, user.userId);
      await this.catalog.assertCatalogAppInstallableOnCluster(
        definition,
        clusterId,
      );
      const room = await this.installer.previewCapacity(definition, {
        clusterId,
        options,
      });
      if (!room.canDeploy) {
        return blocked(
          `The cluster has no room for it: it needs ${room.required.cpu} of CPU and ${room.required.memory} of memory, and ${room.available.cpu} and ${room.available.memory} are free.`,
        );
      }
    } catch (error) {
      return blocked(reasonOf(error));
    }

    return {
      source,
      action: StackImportAction.CREATE,
      create: async (place) => {
        const { operation } = await this.installer.install(
          slug,
          dto,
          user.userId,
          user.email,
          place,
        );
        return { operationId: operation.id };
      },
    };
  }

  private async alreadyThere(
    source: string,
    slug: string,
    name: string,
    {
      install,
      apps,
    }: { install: CatalogInstallEntity; apps: ApplicationEntity[] },
  ): Promise<PlannedComponent> {
    const definition = await this.definitions.findById(
      install.catalogAppDefinitionId,
    );
    if (definition?.slug !== slug) {
      return {
        source,
        action: StackImportAction.BLOCKED,
        message: `The stack already has a component called "${name}", and it is another application.`,
      };
    }
    if (install.status === CatalogInstallStatus.FAILED) {
      return {
        source,
        action: StackImportAction.FAILED,
        application: apps[0],
        message: `Its install failed: ${install.errorMessage ?? 'no reason was recorded'}. Remove it, then import the file again.`,
      };
    }
    if (install.status === CatalogInstallStatus.UNINSTALLING) {
      return {
        source,
        action: StackImportAction.BLOCKED,
        application: apps[0],
        message: 'It is being removed. Try again when that is over.',
      };
    }
    return {
      source,
      action: StackImportAction.EXISTS,
      application: apps[0],
      message:
        install.status === CatalogInstallStatus.RUNNING
          ? undefined
          : 'It is still being installed.',
    };
  }
}

/** Whether it needs an application picked at install, as a connector does. */
function needsAnother({ manifest }: CatalogAppDefinitionEntity): boolean {
  const { spec } = manifest;
  return (
    spec.type !== CatalogAppType.COMPOSED &&
    (spec.dependencies ?? []).some((d) => d.required !== false)
  );
}

function envOf(
  { manifest }: CatalogAppDefinitionEntity,
  options: Record<string, boolean> | undefined,
): CatalogEnvVar[] {
  const { spec } = manifest;
  if (spec.type !== CatalogAppType.COMPOSED) return spec.env ?? [];
  return spec.components
    .filter((c) => !c.when?.option || isOptionOn(spec, options, c.when.option))
    .flatMap((c) => c.env ?? []);
}

function promptsOf(
  definition: CatalogAppDefinitionEntity,
  options: Record<string, boolean> | undefined,
): Map<string, CatalogUserInputPrompt> {
  return new Map(
    envOf(definition, options).flatMap((e) =>
      e.valueFrom && 'userInput' in e.valueFrom
        ? [[e.name, e.valueFrom.userInput] as const]
        : [],
    ),
  );
}
