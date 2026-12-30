import { EntityManager, In, IsNull } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { projectNamespace } from '../../applications/utils/k8s-namespace.util';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { toComponentName, unitsOf } from '../core/stack-components.core';
import {
  StackEntity,
  StackOrigin,
  StackSharedDependency,
} from '../entities/stack.entity';
import {
  STACK_COMPONENT_ELSEWHERE_CODE,
  STACK_COMPONENT_IN_ANOTHER_STACK_CODE,
  STACK_COMPONENT_NOT_READY_CODE,
  STACK_DEPENDENCY_IS_COMPONENT_CODE,
  applicationNotInProject,
  stackConflict,
} from '../stack-errors';
import { stacksHolding, type StackUnit } from './stack-view.util';

export interface ComponentRequest {
  /** Any application of the component: an install is always taken whole. */
  applicationId: string;
  name?: string;
}

export interface NewStack {
  project: ProjectRef;
  clusterId: string;
  name: string;
  origin: StackOrigin;
  createdBy: string | null;
  components: ComponentRequest[];
  sharedDependencies?: StackSharedDependency[];
  /** Names in `components` are only a preference. */
  flexibleNames?: boolean;
}

export interface StackChange {
  stackId: string;
  project: ProjectRef;
  components: ComponentRequest[];
  /** Left as they are when not given. */
  sharedDependencies?: StackSharedDependency[];
  flexibleNames?: boolean;
  allowed?: Allowed;
}

/** The applications the caller was found to be allowed to change. */
export type Allowed = ReadonlySet<string>;

export type ProjectRef = Pick<ProjectEntity, 'id' | 'slug'>;

const INSTALL_ARRIVING: CatalogInstallStatus[] = [
  CatalogInstallStatus.PENDING,
  CatalogInstallStatus.INSTALLING,
];

const INSTALL_IN_MOTION = new Set([
  ...INSTALL_ARRIVING,
  CatalogInstallStatus.UNINSTALLING,
]);

/**
 * Applications of a project, those from before projects included: they run in
 * its space. One made for a temporary instance is a copy, and in no stack.
 */
export function inProject(project: ProjectRef) {
  const permanent = { stackInstanceId: IsNull(), deletedAt: IsNull() };
  return [
    { projectId: project.id, ...permanent },
    {
      projectId: IsNull(),
      k8sNamespace: projectNamespace(project.slug),
      ...permanent,
    },
  ];
}

/** Every row the write touches, held until it commits: two groups cannot take one application. */
export async function lockUnits(
  manager: EntityManager,
  project: ProjectRef,
  requests: ComponentRequest[],
): Promise<StackUnit[]> {
  const all = await manager.find(ApplicationEntity, {
    where: inProject(project),
  });
  const byId = new Map(all.map((a) => [a.id, a]));
  const requested = requests.map((r) => {
    const app = byId.get(r.applicationId);
    if (!app) throw applicationNotInProject(r.applicationId);
    return app;
  });
  const installIds = [
    ...new Set(requested.map(installIdOf).filter((id): id is string => !!id)),
  ];
  const lock = { mode: 'pessimistic_write' } as const;
  const installs = installIds.length
    ? await manager.find(CatalogInstallEntity, {
        where: { id: In(installIds), deletedAt: IsNull() },
        order: { id: 'ASC' },
        lock,
      })
    : [];
  const installById = new Map(installs.map((i) => [i.id, i]));
  const ids = new Set([
    ...requested.map((a) => a.id),
    ...all
      .filter((a) => installById.has(installIdOf(a) ?? ''))
      .map((a) => a.id),
  ]);
  const locked = await manager.find(ApplicationEntity, {
    where: { id: In([...ids]), deletedAt: IsNull() },
    order: { id: 'ASC' },
    lock,
  });
  const fresh = new Map(locked.map((a) => [a.id, a]));
  const gone = requested.find((a) => !fresh.has(a.id));
  if (gone) throw applicationNotInProject(gone.id);
  // In the order they were asked for, each install once with all it holds.
  const ordered = [...ids].map((id) => fresh.get(id)).filter((a) => !!a);
  return unitsOf(ordered, installById);
}

export async function assertAssignable(
  manager: EntityManager,
  stack: StackEntity,
  units: StackUnit[],
): Promise<void> {
  const apps = units.flatMap((u) => u.apps);
  const elsewhere = apps.find((a) => a.clusterId !== stack.clusterId);
  if (elsewhere) {
    throw stackConflict(
      STACK_COMPONENT_ELSEWHERE_CODE,
      `"${elsewhere.name}" runs on another cluster. All the components of a stack run on one cluster; add it as a shared dependency instead.`,
    );
  }
  const platform = apps.find(
    (a) => a.category === ApplicationCategory.SYSTEM || a.systemProtected,
  );
  if (platform) {
    throw stackConflict(
      STACK_COMPONENT_NOT_READY_CODE,
      `"${platform.name}" is part of Flui itself and cannot be in a stack.`,
    );
  }
  const moving = units.find(
    (u) =>
      (u.install && INSTALL_IN_MOTION.has(u.install.status)) ||
      u.apps.some((a) => a.status === ApplicationStatus.DELETING),
  );
  if (moving) {
    throw stackConflict(
      STACK_COMPONENT_NOT_READY_CODE,
      `"${moving.install?.displayName ?? moving.apps[0].name}" is still being installed or removed. Try again when that is over.`,
    );
  }
  const shared = new Set(stack.sharedDependencies.map((d) => d.applicationId));
  const both = apps.find((a) => shared.has(a.id));
  if (both) {
    throw stackConflict(
      STACK_DEPENDENCY_IS_COMPONENT_CODE,
      `"${both.name}" cannot be both a component and a shared dependency of the same stack.`,
    );
  }
  const holding = await stacksHolding(manager, apps);
  const taken = apps.find(
    (a) => (holding.get(a.id)?.id ?? stack.id) !== stack.id,
  );
  if (taken) {
    throw stackConflict(
      STACK_COMPONENT_IN_ANOTHER_STACK_CODE,
      `"${taken.name}" is already in the stack "${holding.get(taken.id)!.name}". An application can be in one stack only.`,
    );
  }
}

/** Installs with a place in the stack and no application yet: no list could name them. */
export async function arrivingIn(
  manager: EntityManager,
  stack: StackEntity,
  units: StackUnit[],
): Promise<CatalogInstallEntity[]> {
  const installs = await manager.find(CatalogInstallEntity, {
    where: {
      stackId: stack.id,
      status: In(INSTALL_ARRIVING),
      deletedAt: IsNull(),
    },
  });
  return installs.filter(
    (i) => !!i.componentName && !units.some((u) => u.install?.id === i.id),
  );
}

export async function withTheirServices(
  manager: EntityManager,
  apps: ApplicationEntity[],
  project: ProjectRef,
): Promise<{ apps: ApplicationEntity[]; components: ComponentRequest[] }> {
  const attached = await manager.find(ApplicationServiceEntity, {
    where: { applicationId: In(apps.map((a) => a.id)), deletedAt: IsNull() },
    order: { name: 'ASC' },
  });
  const ids = attached
    .map((s) => s.bbApplicationId)
    .filter((id): id is string => !!id);
  const services = ids.length
    ? await manager.find(ApplicationEntity, {
        where: {
          id: In(ids),
          projectId: project.id,
          clusterId: apps[0].clusterId,
          deletedAt: IsNull(),
        },
      })
    : [];
  return {
    apps: [...apps, ...services],
    components: [
      ...apps.map((app) => ({ applicationId: app.id })),
      ...services.map((service) => {
        const row = attached.find((s) => s.bbApplicationId === service.id)!;
        const owner = apps.find((a) => a.id === row.applicationId)!;
        return {
          applicationId: service.id,
          name: toComponentName(`${owner.name}-${row.name}`),
        };
      }),
    ],
  };
}
