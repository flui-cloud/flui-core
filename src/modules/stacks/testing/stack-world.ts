import { EntityManager, EntityTarget, ObjectLiteral } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { IdentityRole } from '../../auth/entities/user.entity';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { IAM_ROLE } from '../../iam/constants/iam-roles';
import { PolicyEngineService } from '../../iam/services/policy-engine.service';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { PreviewWorkflowEntity } from '../../preview-builds/entities/preview-workflow.entity';
import { StackEntity } from '../entities/stack.entity';
import { VolumePauseLeaseService } from '../../applications/services/volume-pause-lease.service';
import { PAUSED_AT_ANNOTATION } from '../../infrastructure/shared/utils/volume-pause-marks';
import { OpenStopsService } from '../data/real/open-stops.service';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackLinksService } from '../services/stack-links.service';
import { StackMembershipService } from '../services/stack-membership.service';
import { wireStacks } from './wire-stacks';
import { byCodeUnit } from '../../../common/utils/by-code-unit.util';

export const PROJECT_A = '11111111-1111-4111-8111-111111111111';
export const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const LONG_AGO = new Date('2026-01-01T00:00:00Z');

export const BOB = {
  userId: '99999999-9999-4999-8999-999999999999',
  email: 'bob@acme.com',
  role: IdentityRole.USER,
  isAdmin: false,
} as unknown as AuthenticatedUser;
export const ADMIN: AuthenticatedUser = { ...BOB, isAdmin: true };

export const grant = (selector: object, role: string = IAM_ROLE.OPERATOR) => ({
  role,
  scopeType: 'selector',
  scopeRef: null,
  selector,
});

const byWhere = <T extends object>(table: MemoryRepository<T>) =>
  ({
    findOne: table.findOne,
    findBy: (where: Record<string, unknown>) => table.find({ where }),
  }) as never;

/** The stacks services over rows in memory, with the real rules on who may do what. */
export function stackWorld(bindings: object[] = []) {
  const apps = new MemoryRepository<ApplicationEntity>();
  const installs = new MemoryRepository<CatalogInstallEntity>();
  const services = new MemoryRepository<ApplicationServiceEntity>();
  const stacks = new MemoryRepository<StackEntity>();
  const instances = new MemoryRepository<StackInstanceEntity>();
  const projects = new MemoryRepository<ProjectEntity>([
    { id: PROJECT_A, slug: 'shop' } as ProjectEntity,
    { id: PROJECT_B, slug: 'billing' } as ProjectEntity,
  ]);
  const tables = new Map<unknown, MemoryRepository<ObjectLiteral>>([
    [ApplicationEntity, apps],
    [CatalogInstallEntity, installs],
    [ApplicationServiceEntity, services],
    [StackEntity, stacks],
    [StackInstanceEntity, instances],
    [ProjectEntity, projects],
    [PreviewWorkflowEntity, new MemoryRepository<PreviewWorkflowEntity>()],
  ]);
  const of = (entity: EntityTarget<ObjectLiteral>) => tables.get(entity)!;
  const locked: unknown[] = [];
  const failing: { on?: unknown } = {};
  /** What an import, and then any other write, finds out about imports in the project. */
  const lock = { free: true, importing: false };
  /** What somebody else commits while a write waits for the project. */
  const waiting: { meanwhile?: () => void } = {};
  const manager = {
    find: async (
      entity: never,
      query: { lock?: unknown; where?: Record<string, unknown> },
    ) => {
      if (query.lock) locked.push(entity);
      return of(entity).find(query);
    },
    findOne: (
      entity: never,
      query: { lock?: unknown; where?: Record<string, unknown> },
    ) => {
      if (query.lock) {
        locked.push(entity);
        if (entity === (ProjectEntity as never)) {
          const meanwhile = waiting.meanwhile;
          waiting.meanwhile = undefined;
          meanwhile?.();
        }
      }
      return of(entity).findOne(query);
    },
    create: (entity: never, row: object) => of(entity).create(row),
    save: (row: ObjectLiteral) => stacks.save(row as StackEntity),
    update: async (entity: never, where: never, set: object) => {
      if (failing.on === entity) throw new Error('the database went away');
      const values = Object.entries(set).filter(
        ([, value]) => typeof value !== 'function',
      );
      return of(entity).update(where, Object.fromEntries(values));
    },
    query: async () => [{ free: !lock.importing }],
    getRepository: (entity: never) => ({
      find: of(entity).find.bind(of(entity)),
      update: (where: never, set: object) => manager.update(entity, where, set),
    }),
  } as unknown as EntityManager;
  const db = {
    manager,
    transaction: async <T>(work: (m: EntityManager) => Promise<T>) => {
      const before = [...tables.values()].map((table) =>
        table.rows.map((row) => ({ row, was: { ...row } })),
      );
      try {
        return await work(manager);
      } catch (error) {
        [...tables.values()].forEach((table, i) => {
          table.rows.splice(0, table.rows.length);
          for (const { row, was } of before[i]) {
            table.rows.push(Object.assign(row, was));
          }
        });
        throw error;
      }
    },
  };

  const qb: Record<string, unknown> = {};
  qb.where = () => qb;
  qb.orWhere = () => qb;
  qb.getMany = async () => bindings;
  const clusters = new MemoryRepository([
    { id: 'c1', name: 'prod', provider: 'hetzner' },
    { id: 'c2', name: 'test', provider: 'hetzner' },
  ]);
  const access = new ApplicationAccessService(
    new PolicyEngineService(
      { createQueryBuilder: () => qb } as never,
      { find: async () => [] } as never,
    ),
    byWhere(projects),
    byWhere(clusters),
    {} as never,
  );
  const membership = new StackMembershipService(db as never);
  const links = new StackLinksService(
    installs as never,
    services as never,
    {
      decrypt: (sealed: string) => {
        if (!sealed.startsWith('sealed:')) throw new Error('bad key');
        return sealed.slice('sealed:'.length);
      },
    } as never,
  );
  const fence = {
    fails: false,
    opened: [] as object[],
    open: async (place: object) => {
      if (fence.fails) throw new Error('connect ETIMEDOUT');
      fence.opened.push(place);
    },
  };
  /** What the cluster says of what a copy stopped, by its name. */
  const paused = {
    silent: false,
    at: {} as Record<string, string>,
  };
  const openStops = new OpenStopsService(
    Object.assign(Object.create(clusters) as object, {
      findOne: async () => ({ status: 'ready', kubeconfigEncrypted: 'k' }),
      manager: Object.assign(manager, { transaction: db.transaction }),
    }) as never,
    { decrypt: (sealed: string) => sealed } as never,
    new VolumePauseLeaseService({
      getResource: async (_k: string, _kind: string, name: string) => {
        if (paused.silent) throw new Error('connect ETIMEDOUT');
        return {
          metadata: {
            annotations: { [PAUSED_AT_ANNOTATION]: paused.at[name] },
          },
          spec: { replicas: name in paused.at ? 0 : 1 },
          status: { readyReplicas: name in paused.at ? 0 : 1 },
        };
      },
    } as never),
    { reconcileObserved: async () => undefined } as never,
  );
  const service = wireStacks(
    Object.assign(stacks, { manager }) as never,
    apps as never,
    installs as never,
    projects as never,
    access,
    membership,
    links,
    fence as never,
    openStops,
  );

  const project = (id: string) => projects.rows.find((p) => p.id === id)!;
  const app = (id: string, more: Partial<ApplicationEntity> = {}) => {
    const { projectId = PROJECT_A } = more;
    const row = {
      id,
      name: id,
      slug: `${id}-x1`,
      status: 'running',
      category: 'user',
      clusterId: 'c1',
      k8sNamespace: projectId ? `p-${project(projectId).slug}` : 'user-bob',
      metadata: {},
      labels: {},
      env: [],
      tags: [],
      stackId: null,
      componentName: null,
      createdAt: LONG_AGO,
      updatedAt: LONG_AGO,
      deletedAt: null,
      ...more,
      projectId,
    } as unknown as ApplicationEntity;
    apps.rows.push(row);
    return row;
  };
  /** An install with one application for each part. */
  const install = (
    id: string,
    parts: string[],
    more: Partial<CatalogInstallEntity> = {},
  ) => {
    const row = {
      id,
      displayName: id,
      slug: id,
      status: 'running',
      clusterId: 'c1',
      stackId: null,
      componentName: null,
      createdAt: LONG_AGO,
      updatedAt: LONG_AGO,
      deletedAt: null,
      ...more,
    } as unknown as CatalogInstallEntity;
    installs.rows.push(row);
    for (const part of parts) {
      app(`${id}-${part}`, {
        metadata: { catalogInstallId: id },
        labels: { 'flui.cloud/composed-component': part },
      });
    }
    return row;
  };
  /** A permanent copy of a stack while it is made, with how far its data is. */
  const copyOf = (stackId: string, data: object) => {
    const row = {
      id: `copy-of-${stackId}`,
      name: 'copy',
      projectId: PROJECT_B,
      cloning: { state: 'making', from: { stackId, name: 'shop' }, data },
      deletedAt: null,
    } as unknown as StackEntity;
    stacks.rows.push(row);
    return row;
  };
  const snapshot = () =>
    JSON.stringify([...tables.values()].map((table) => table.rows));

  return {
    paused,
    openStops,
    copyOf,
    apps,
    installs,
    services,
    stacks,
    instances,
    projects,
    manager,
    access,
    membership,
    service,
    fence,
    project,
    app,
    install,
    locked,
    failing,
    waiting,
    lock,
    snapshot,
    members: (stackId: string) =>
      apps.rows
        .filter((a) => a.stackId === stackId)
        .map((a) => [a.id, a.componentName])
        .sort((a, b) => byCodeUnit(String(a), String(b))),
  };
}

export type StackWorld = ReturnType<typeof stackWorld>;

export const codeOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'no refusal',
    (error: {
      getResponse?: () => { code?: string };
      getStatus?: () => number;
      message: string;
    }) => error.getResponse?.().code ?? error.getStatus?.() ?? error.message,
  );
