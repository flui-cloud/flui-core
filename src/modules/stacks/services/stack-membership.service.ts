import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  Not,
  QueryFailedError,
} from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { projectNamespace } from '../../applications/utils/k8s-namespace.util';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { advisoryKey } from '../../common/leadership/advisory-lock';
import { ProjectEntity } from '../../projects/entities/project.entity';
import {
  ComponentUnit,
  nameComponents,
  toComponentName,
  unitsOf,
} from '../core/stack-components.core';
import { mayHoldUnready } from '../core/real-data-held.core';
import { isWorkedOn } from '../core/stack-cloning.core';
import {
  StackEntity,
  StackOrigin,
  StackSharedDependency,
} from '../entities/stack.entity';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { assertStackNotStoppedForCopy } from '../release-hold';
import { HAS_TEMPORARY_INSTANCES_CODE } from '../removal/removal-errors';
import {
  askThoseConfirmed,
  standingIn,
} from '../repositories/standing-instances';
import {
  STACK_CHANGED_CODE,
  STACK_COMPONENT_ELSEWHERE_CODE,
  STACK_COMPONENT_IN_ANOTHER_STACK_CODE,
  STACK_COMPONENT_NOT_READY_CODE,
  STACK_DEPENDENCY_IS_COMPONENT_CODE,
  STACK_NAME_TAKEN_CODE,
  applicationNotInProject,
  cloneDataIsUnready,
  componentNameTaken,
  projectNotFound,
  stackCloning,
  stackConflict,
  stackNameTaken,
  stackNotFound,
} from '../stack-errors';
import { stacksHolding } from './stack-view.util';

export interface ComponentRequest {
  /** Any application of the component: an install is always taken whole. */
  applicationId: string;
  name?: string;
}

type ProjectRef = Pick<ProjectEntity, 'id' | 'slug'>;

interface NewStack {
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

interface StackChange {
  stackId: string;
  project: ProjectRef;
  components: ComponentRequest[];
  /** Left as they are when not given. */
  sharedDependencies?: StackSharedDependency[];
  flexibleNames?: boolean;
  allowed?: Allowed;
}

/** The applications the caller was found to be allowed to change. */
type Allowed = ReadonlySet<string>;

type StackUnit = ComponentUnit<ApplicationEntity, CatalogInstallEntity>;

const INSTALL_ARRIVING: CatalogInstallStatus[] = [
  CatalogInstallStatus.PENDING,
  CatalogInstallStatus.INSTALLING,
];
const INSTALL_IN_MOTION: CatalogInstallStatus[] = [
  ...INSTALL_ARRIVING,
  CatalogInstallStatus.UNINSTALLING,
];

const UNIQUE_VIOLATION = '23505';

/** Held for as long as a file is being imported in the project. */
export const importLock = (projectId: string) => `stack-import:${projectId}`;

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

/**
 * The only writer of `stackId` and `componentName`. An install and every
 * application of it are written together, so whoever loads one of them never
 * has to work the other out. Decides nothing about who may ask.
 */
@Injectable()
export class StackMembershipService {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  create(input: NewStack): Promise<StackEntity> {
    return this.write(input.project.id, (manager) =>
      this.createIn(manager, input),
    );
  }

  setComponents(input: StackChange): Promise<StackEntity> {
    return this.write(input.project.id, (manager) =>
      this.setComponentsIn(manager, input),
    );
  }

  rename(
    stackId: string,
    projectId: string,
    name: string,
    allowed?: Allowed,
  ): Promise<StackEntity> {
    return this.write(projectId, async (manager) => {
      const stack = await this.lock(manager, stackId, projectId);
      await this.assertNoneAppeared(manager, stack, allowed);
      await this.assertNameFree(manager, projectId, name, stack.id);
      stack.name = name;
      return manager.save(stack);
    });
  }

  /**
   * The group goes; its applications stay exactly as they are. Its temporary
   * instances go with it only when `instances` names every one of them.
   */
  dissolve(
    stackId: string,
    projectId: string,
    allowed?: Allowed,
    instances: string[] = [],
    /** Undoes on its cluster what only its record tells of. When it fails, the stack stays. */
    leave?: (stack: StackEntity) => Promise<void>,
  ): Promise<void> {
    return this.write(projectId, async (manager) => {
      const stack = await this.lock(manager, stackId, projectId);
      if (stack.cloning && isWorkedOn(stack.cloning)) {
        throw stackCloning(stack.name);
      }
      if (mayHoldUnready(stack.cloning?.data)) {
        throw cloneDataIsUnready(stack.name);
      }
      await assertStackNotStoppedForCopy(manager, stack.id);
      await this.assertNoneAppeared(manager, stack, allowed);
      await askThoseConfirmed(
        manager.getRepository(StackInstanceEntity),
        { stackId: stack.id },
        instances,
        { code: HAS_TEMPORARY_INSTANCES_CODE, what: `Stack "${stack.name}"` },
      );
      await leave?.(stack);
      await this.dissolveIn(manager, stack);
    });
  }

  /**
   * The row of a permanent copy, in the transaction that writes what it is
   * made of: its components are born in it, and none is moved here.
   */
  async openClone(
    manager: EntityManager,
    input: Pick<
      StackEntity,
      | 'id'
      | 'projectId'
      | 'clusterId'
      | 'name'
      | 'sharedDependencies'
      | 'createdBy'
      | 'cloning'
    >,
  ): Promise<void> {
    await this.holdProject(manager, input.projectId);
    await this.assertNameFree(manager, input.projectId, input.name);
    await manager.save(
      manager.create(StackEntity, {
        ...input,
        slug: toComponentName(input.name),
        origin: StackOrigin.CLONE,
      }),
    );
  }

  /** The live stack a project already has under this name. */
  async findByName(
    projectId: string,
    name: string,
  ): Promise<StackEntity | null> {
    const [stack] = await this.called(this.db.manager, projectId, name);
    return stack ?? null;
  }

  /** Adds components and shared dependencies to a stack; what it has stays. */
  join(input: {
    stackId: string;
    project: ProjectRef;
    components: ComponentRequest[];
    sharedDependencies?: StackSharedDependency[];
    allowed?: Allowed;
  }): Promise<StackEntity> {
    return this.write(input.project.id, async (manager) => {
      const stack = await this.lock(manager, input.stackId, input.project.id);
      const added = input.sharedDependencies ?? [];
      return this.addIn(manager, stack, {
        project: input.project,
        components: input.components,
        allowed: input.allowed,
        sharedDependencies: [
          ...stack.sharedDependencies.filter(
            (d) => !added.some((a) => a.name === d.name),
          ),
          ...added,
        ],
      });
    });
  }

  /**
   * An install that was given its place in a stack before it had applications
   * hands it to those it has now. Safe to repeat.
   */
  async followInstall(installId: string): Promise<void> {
    const where = { id: installId, deletedAt: IsNull() };
    const known = await this.db.manager.findOne(CatalogInstallEntity, {
      where,
    });
    if (!known?.stackId || !known.projectId) return;
    await this.write(known.projectId, async (manager) => {
      const project = await manager.findOne(ProjectEntity, {
        where: { id: known.projectId },
      });
      const all = await manager.find(ApplicationEntity, {
        where: inProject(project),
        order: { id: 'ASC' },
      });
      const install = await manager.findOne(CatalogInstallEntity, { where });
      if (!install?.stackId || !install.componentName) return;
      const [unit] = unitsOf(
        all.filter((a) => installIdOf(a) === install.id),
        new Map([[install.id, install]]),
      );
      if (!unit) return;
      const taken = all
        .filter((a) => a.stackId === install.stackId && !unit.apps.includes(a))
        .map((a) => a.componentName);
      const { components, clash } = nameComponents(
        [unit],
        () => install.componentName,
        taken,
      );
      if (clash) throw componentNameTaken(clash);
      for (const app of unit.apps) {
        await manager.update(
          ApplicationEntity,
          { id: app.id },
          member(install.stackId, components[0].appNames.get(app.id)!),
        );
      }
    });
  }

  /**
   * Records that these applications were created by one action, with the
   * services their manifests asked for. Safe to repeat: applications already
   * together stay in their stack, and one somebody has since put elsewhere is
   * not taken back. Null when there is nothing to group.
   */
  async registerCreatedTogether(input: {
    clusterId: string;
    name: string;
    /** Used when the project already has a stack called `name`. */
    otherwise: string;
    createdBy: string | null;
    applicationIds: string[];
  }): Promise<string | null> {
    const where = { id: In(input.applicationIds), deletedAt: IsNull() };
    const [first] = await this.db.manager.find(ApplicationEntity, { where });
    if (!first?.projectId) return null;
    const project = await this.db.manager.findOne(ProjectEntity, {
      where: { id: first.projectId },
    });
    if (!project) return null;

    return this.write(project.id, async (manager) => {
      const created = await manager.find(ApplicationEntity, { where });
      if (created.some((a) => a.projectId !== project.id)) return null;
      const apps = created.filter((a) => a.clusterId === input.clusterId);
      if (apps.length === 0) return null;
      const requests = await this.withTheirServices(manager, apps, project);
      const holding = await stacksHolding(manager, requests.apps);
      const [stack, another] = new Map(
        [...holding.values()].map((s) => [s.id, s]),
      ).values();
      if (another) return null;
      if (stack) {
        const missing = requests.components.filter(
          (c) => !holding.has(c.applicationId),
        );
        if (missing.length === 0 || stack.cloning) return stack.id;
        await this.addIn(manager, stack, {
          project,
          components: missing,
          flexibleNames: true,
        });
        return stack.id;
      }
      if (requests.components.length < 2) return null;

      let { name } = input;
      if (!(await this.freeName(manager, project.id, name))) {
        name = input.otherwise;
        await this.freeName(manager, project.id, name);
      }
      const made = await this.createIn(manager, {
        project,
        clusterId: input.clusterId,
        name,
        origin: StackOrigin.MANIFEST,
        createdBy: input.createdBy,
        components: requests.components,
        flexibleNames: true,
      });
      return made.id;
    });
  }

  private async addIn(
    manager: EntityManager,
    stack: StackEntity,
    input: Omit<StackChange, 'stackId'>,
  ): Promise<StackEntity> {
    const members = await this.membersOf(manager, stack);
    const added = new Set(input.components.map((c) => c.applicationId));
    return this.setComponentsIn(manager, {
      ...input,
      stackId: stack.id,
      components: [
        ...members
          .filter((m) => !added.has(m.id))
          .map((m) => ({ applicationId: m.id })),
        ...input.components,
      ],
    });
  }

  private membersOf(
    manager: EntityManager,
    stack: StackEntity,
  ): Promise<ApplicationEntity[]> {
    return manager.find(ApplicationEntity, {
      where: {
        stackId: stack.id,
        clusterId: stack.clusterId,
        deletedAt: IsNull(),
      },
    });
  }

  /** Who may change what was decided before the project was held: anything newer was not looked at. */
  private async assertNoneAppeared(
    manager: EntityManager,
    stack: StackEntity,
    allowed: Allowed | undefined,
    touched: ApplicationEntity[] = [],
  ): Promise<void> {
    if (!allowed) return;
    const now = [...(await this.membersOf(manager, stack)), ...touched];
    if (now.some((a) => !allowed.has(a.id))) {
      throw stackConflict(
        STACK_CHANGED_CODE,
        'An application joined this stack while you were changing it. Look at the stack and try again.',
      );
    }
  }

  private async createIn(
    manager: EntityManager,
    input: NewStack,
  ): Promise<StackEntity> {
    await this.assertNameFree(manager, input.project.id, input.name);
    const stack = await manager.save(
      manager.create(StackEntity, {
        projectId: input.project.id,
        clusterId: input.clusterId,
        name: input.name,
        slug: toComponentName(input.name),
        origin: input.origin,
        sharedDependencies: input.sharedDependencies ?? [],
        createdBy: input.createdBy,
      }),
    );
    await this.assign(
      manager,
      stack,
      input.project,
      input.components,
      input.flexibleNames,
    );
    return stack;
  }

  private async setComponentsIn(
    manager: EntityManager,
    input: StackChange,
  ): Promise<StackEntity> {
    const stack = await this.lock(manager, input.stackId, input.project.id);
    if (stack.cloning) throw stackCloning(stack.name);
    const stays = new Set(input.components.map((c) => c.applicationId));
    const members = await this.membersOf(manager, stack);
    if (members.some((m) => !stays.has(m.id))) {
      await assertStackNotStoppedForCopy(manager, stack.id);
    }
    if (input.sharedDependencies) {
      stack.sharedDependencies = input.sharedDependencies;
    }
    stack.updatedAt = new Date();
    await manager.save(stack);
    await this.assign(
      manager,
      stack,
      input.project,
      input.components,
      input.flexibleNames,
      input.allowed,
    );
    return stack;
  }

  private async dissolveIn(
    manager: EntityManager,
    stack: StackEntity,
  ): Promise<void> {
    await this.release(manager, stack.id);
    stack.cloning = null;
    stack.deletedAt = new Date();
    await manager.save(stack);
  }

  /**
   * Whether a stack can take this name. One an earlier apply made, with no
   * application left anywhere, is dissolved to give it back; one a person made
   * is theirs, empty or not. So is one a file is being imported into: it is
   * empty until its first application is there.
   */
  private async freeName(
    manager: EntityManager,
    projectId: string,
    name: string,
  ): Promise<boolean> {
    const [stack] = await this.called(manager, projectId, name);
    if (!stack) return true;
    if (stack.origin !== StackOrigin.MANIFEST) return false;
    const where = { stackId: stack.id, deletedAt: IsNull() };
    if (await manager.findOne(ApplicationEntity, { where })) return false;
    if (await manager.findOne(CatalogInstallEntity, { where })) return false;
    const instances = manager.getRepository(StackInstanceEntity);
    if ((await standingIn(instances, { stackId: stack.id })).length) {
      return false;
    }
    const [row] = await manager.query(
      'SELECT pg_try_advisory_xact_lock($1, $2) AS free',
      advisoryKey(importLock(projectId)),
    );
    if (row?.free !== true) return false;
    await this.dissolveIn(manager, stack);
    return true;
  }

  private async withTheirServices(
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

  private async assign(
    manager: EntityManager,
    stack: StackEntity,
    project: ProjectRef,
    requests: ComponentRequest[],
    flexibleNames = false,
    allowed?: Allowed,
  ): Promise<void> {
    const units = await this.lockUnits(manager, stack, project, requests);
    await this.assertNoneAppeared(
      manager,
      stack,
      allowed,
      units.flatMap((u) => u.apps),
    );
    await this.assertAssignable(manager, stack, units);
    const arriving = await this.arrivingIn(manager, stack, units);

    const wanted = new Map(requests.map((r) => [r.applicationId, r.name]));
    const kept = (unit: StackUnit) =>
      unit.install
        ? unit.install.stackId === stack.id && unit.install.componentName
        : unit.apps[0].stackId === stack.id && unit.apps[0].componentName;
    const asked = (unit: StackUnit) =>
      unit.apps.map((a) => wanted.get(a.id)).find((name) => !!name) ||
      kept(unit) ||
      null;
    const reserved = [
      ...stack.sharedDependencies.map((d) => d.name),
      ...arriving.map((i) => i.componentName),
    ];

    let named = nameComponents(units, asked, reserved);
    if (named.clash && flexibleNames) {
      named = nameComponents(units, (unit) => kept(unit) || null, reserved);
    }
    if (named.clash) throw componentNameTaken(named.clash);

    await this.release(manager, stack.id, arriving);
    for (const component of named.components) {
      if (component.install) {
        await manager.update(
          CatalogInstallEntity,
          { id: component.install.id },
          member(stack.id, component.name),
        );
      }
      for (const app of component.apps) {
        await manager.update(
          ApplicationEntity,
          { id: app.id },
          member(stack.id, component.appNames.get(app.id)!),
        );
      }
    }
  }

  /** Installs with a place in the stack and no application yet: no list could name them. */
  private async arrivingIn(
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

  /** Every row the write touches, held until it commits: two groups cannot take one application. */
  private async lockUnits(
    manager: EntityManager,
    stack: StackEntity,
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

  private async assertAssignable(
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
        (u.install && INSTALL_IN_MOTION.includes(u.install.status)) ||
        u.apps.some((a) => a.status === ApplicationStatus.DELETING),
    );
    if (moving) {
      throw stackConflict(
        STACK_COMPONENT_NOT_READY_CODE,
        `"${moving.install?.displayName ?? moving.apps[0].name}" is still being installed or removed. Try again when that is over.`,
      );
    }
    const shared = new Set(
      stack.sharedDependencies.map((d) => d.applicationId),
    );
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

  private async release(
    manager: EntityManager,
    stackId: string,
    except: CatalogInstallEntity[] = [],
  ): Promise<void> {
    await manager.update(
      CatalogInstallEntity,
      except.length
        ? { stackId, id: Not(In(except.map((i) => i.id))) }
        : { stackId },
      member(null, null),
    );
    await manager.update(ApplicationEntity, { stackId }, member(null, null));
  }

  private async lock(
    manager: EntityManager,
    id: string,
    projectId: string,
  ): Promise<StackEntity> {
    const stack = await manager.findOne(StackEntity, {
      where: { id, projectId, deletedAt: IsNull() },
      lock: { mode: 'pessimistic_write' },
    });
    if (!stack) throw stackNotFound();
    return stack;
  }

  private async assertNameFree(
    manager: EntityManager,
    projectId: string,
    name: string,
    except?: string,
  ): Promise<void> {
    const taken = await this.called(manager, projectId, name);
    if (taken.some((s) => s.id !== except)) throw stackNameTaken(name);
  }

  private async called(
    manager: EntityManager,
    projectId: string,
    name: string,
  ): Promise<StackEntity[]> {
    const slug = toComponentName(name);
    const live = await manager.find(StackEntity, {
      where: { projectId, deletedAt: IsNull() },
    });
    return live.filter(
      (s) => s.slug === slug || toComponentName(s.name) === slug,
    );
  }

  private async holdProject(
    manager: EntityManager,
    projectId: string,
  ): Promise<void> {
    const project = await manager.findOne(ProjectEntity, {
      where: { id: projectId },
      lock: { mode: 'for_no_key_update' },
    });
    if (!project) throw projectNotFound(projectId);
  }

  /**
   * One write at a time in a project. Leaving a stack touches applications the
   * request does not name, so locking those it names is not enough: two writes
   * would hold each other's rows. New applications in the project do not wait.
   */
  private async write<T>(
    projectId: string,
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.db.transaction(async (manager) => {
        await this.holdProject(manager, projectId);
        return work(manager);
      });
    } catch (error) {
      const failure =
        error instanceof QueryFailedError
          ? (error.driverError as { code?: string; constraint?: string })
          : null;
      if (failure?.code !== UNIQUE_VIOLATION) throw error;
      if (failure.constraint === 'UQ_stacks_project_slug') {
        throw stackConflict(
          STACK_NAME_TAKEN_CODE,
          'A stack with this name was just created in this project. Choose another name.',
        );
      }
      throw error;
    }
  }
}

/** Joining or leaving a stack is no change to the application: its date stays. */
function member(stackId: string | null, componentName: string | null) {
  return { stackId, componentName, updatedAt: () => '"updatedAt"' };
}
