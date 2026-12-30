import { EntityManager, In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import {
  ComponentUnit,
  nameComponents,
  toComponentName,
  unitsOf,
} from '../core/stack-components.core';
import {
  StackComponentResponseDto,
  StackResponseDto,
  StackSharedDependencyResponseDto,
} from '../dto/stack-response.dto';
import { defaultsDto } from '../dto/instance-settings.dto';
import type { CopiedDataDto } from '../dto/stack-response.dto';
import { StackEntity } from '../entities/stack.entity';

export type StackUnit = ComponentUnit<ApplicationEntity, CatalogInstallEntity>;

export interface SharedApps {
  /** Those that still exist. */
  live: ReadonlySet<string>;
  /** Those the caller may read, by id. */
  readable: ReadonlyMap<string, ApplicationEntity>;
}

/** Really in the stack: one moved to another cluster has left it. */
export const isMember = (
  stack: Pick<StackEntity, 'id' | 'clusterId'>,
  app: Pick<ApplicationEntity, 'stackId' | 'clusterId'>,
): boolean => app.stackId === stack.id && app.clusterId === stack.clusterId;

/** The live stack each of these applications is really in, by application id. */
export async function stacksHolding(
  manager: Pick<EntityManager, 'find'>,
  apps: ApplicationEntity[],
): Promise<Map<string, StackEntity>> {
  const ids = [
    ...new Set(apps.map((a) => a.stackId).filter((id): id is string => !!id)),
  ];
  const stacks = ids.length
    ? await manager.find(StackEntity, {
        where: { id: In(ids), deletedAt: IsNull() },
      })
    : [];
  return new Map(
    apps.flatMap((app) => {
      const stack = stacks.find((s) => isMember(s, app));
      return stack ? [[app.id, stack] as const] : [];
    }),
  );
}

/** The permanent applications somebody may read that go by this name, or by this short name. */
export async function readableCalled(
  apps: Repository<ApplicationEntity>,
  access: ApplicationAccessService,
  user: AuthenticatedUser,
  ref: string,
): Promise<ApplicationEntity[]> {
  const found = await apps.find({
    where: [
      { name: ref, stackInstanceId: IsNull(), deletedAt: IsNull() },
      { slug: ref, stackInstanceId: IsNull(), deletedAt: IsNull() },
    ],
  });
  return access.filterReadable(user, found);
}

function componentDto(
  unit: StackUnit,
  name: string,
  nameOf: (app: ApplicationEntity) => string,
  /** Of the applications of the unit, some are kept from the caller. */
  partial: boolean,
): StackComponentResponseDto {
  const { install } = unit;
  const served =
    install?.status === CatalogInstallStatus.RUNNING &&
    !!install.resolvedFqdn &&
    !partial;
  return {
    name,
    catalogInstallId: install?.id ?? null,
    catalogInstallName: install?.displayName ?? null,
    catalogInstallUrl: served ? `https://${install.resolvedFqdn}` : null,
    applications: unit.apps.map((app) => ({
      id: app.id,
      name: app.name,
      slug: app.slug,
      componentName: nameOf(app),
      status: app.status,
    })),
  };
}

function sharedDto(
  stack: StackEntity,
  shared: SharedApps,
  partial: boolean,
): StackSharedDependencyResponseDto[] {
  return stack.sharedDependencies.map((dependency) => {
    const app = shared.readable.get(dependency.applicationId ?? '');
    const address = partial ? null : (dependency.address ?? null);
    return {
      name: dependency.name,
      applicationId: app?.id ?? null,
      applicationName: app?.name ?? null,
      address,
      onCopy: dependency.onCopy,
      unavailable: !app && !address,
      deleted:
        !!dependency.applicationId &&
        !shared.live.has(dependency.applicationId),
    };
  });
}

const copiedDto = ({ copiedData }: StackEntity): CopiedDataDto | null => {
  if (!copiedData) return null;
  const { from, at, notAnonymized, reachesOriginal = true } = copiedData;
  return { from, at, notAnonymized, reachesOriginal };
};

export function savedStackDto(
  stack: StackEntity,
  members: ApplicationEntity[],
  readable: ReadonlySet<string>,
  installs: Map<string, CatalogInstallEntity>,
  shared: SharedApps,
): StackResponseDto {
  const visible = members.filter((a) => readable.has(a.id));
  const partial = visible.length < members.length;
  const nameOf = (app: ApplicationEntity) =>
    app.componentName ?? toComponentName(app.name);
  return {
    id: stack.id,
    saved: true,
    projectId: stack.projectId,
    clusterId: stack.clusterId,
    name: stack.name,
    slug: stack.slug,
    origin: stack.origin,
    components: unitsOf(visible, installs)
      .map((unit) =>
        componentDto(
          unit,
          unit.install?.componentName ?? nameOf(unit.apps[0]),
          nameOf,
          !!unit.install &&
            members.some(
              (a) => !readable.has(a.id) && installIdOf(a) === unit.install!.id,
            ),
        ),
      )
      .sort((a, b) => a.name.localeCompare(b.name)),
    cloning: stack.cloning?.state ?? null,
    copiedData: copiedDto(stack),
    partial,
    sharedDependencies: sharedDto(stack, shared, partial),
    instanceDefaults: defaultsDto(stack.instanceDefaults),
    createdAt: stack.createdAt,
    updatedAt: stack.updatedAt,
  };
}

/** An install or an application nobody grouped, shown as a stack. Nothing is stored. */
export function computedStackDto(
  projectId: string,
  unit: StackUnit,
  readable: ReadonlySet<string>,
): StackResponseDto {
  const visible = unit.apps.filter((a) => readable.has(a.id));
  const [component] = nameComponents([unit], () => null).components;
  const of = unit.install ?? unit.apps[0];
  return {
    id: unit.install ? `install:${unit.install.id}` : `app:${of.id}`,
    saved: false,
    projectId,
    clusterId: unit.apps[0].clusterId,
    name: unit.install?.displayName ?? unit.apps[0].name,
    slug: of.slug,
    origin: null,
    components: [
      componentDto(
        { ...unit, apps: visible },
        component.name,
        (app) => component.appNames.get(app.id)!,
        visible.length < unit.apps.length,
      ),
    ],
    cloning: null,
    copiedData: null,
    partial: visible.length < unit.apps.length,
    sharedDependencies: [],
    instanceDefaults: null,
    createdAt: of.createdAt,
    updatedAt: of.updatedAt,
  };
}
