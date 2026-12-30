import 'reflect-metadata';
import {
  ACTION_CYCLE_KEY,
  ActionCycleDecl,
} from '../../action-cycle/action-cycle.decorator';
import { ActionRisk, toldOf } from '../../action-cycle/action-risks.core';
import { ActionSubjectNames } from '../../action-cycle/action-subject-names';
import { StackStateReader } from '../../action-cycle/stack-state.reader';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import type { StackEntity } from '../entities/stack.entity';
import { PROJECT, unseal } from './stack-copy-rows';
import { STACK_ID, copyWorld, id } from './stack-copy-world';

export const INSTANCE_ID = id(99);

/** The stack of `copyWorld` as the readers of a request find it: `mail` is what it shares. */
export function requestStateWorld(stack: Partial<StackEntity> = {}) {
  const world = copyWorld();
  const { tables } = world;
  const [row] = tables.stacks;
  Object.assign(row, stack);
  const down: { now?: boolean } = {};
  const live = () =>
    tables.instances.filter((i) => i.stackId === STACK_ID && !i.cleaningSince);
  const db = {
    query: async (sql: string, args: unknown[] = []): Promise<unknown[]> => {
      if (down.now) throw new Error('down');
      if (sql.includes('FROM "stack_instances"')) {
        if (sql.includes('LIKE')) {
          const key = new RegExp(`^${String(args[1]).replaceAll('%', '.*')}$`);
          return live().filter((i) => key.test(i.originKey));
        }
        return tables.instances
          .filter(
            (i) => i.id === args[0] && i.projectId === (args[1] ?? i.projectId),
          )
          .map((i) => ({ ...i, previews: row.previews }));
      }
      if (sql.includes('FROM "stacks"')) {
        return tables.stacks
          .filter(
            (s) => s.id === args[0] && s.projectId === (args[1] ?? s.projectId),
          )
          .map((s) => ({
            ...s,
            forks: !!s.forkPreviews,
            defaults: s.instanceDefaults,
            open: s.instanceDefaults?.signIn === false,
            shared: s.sharedDependencies,
            choice: s.cloning?.realData?.databases ?? null,
            asked: !!s.cloning?.realData,
          }));
      }
      return [];
    },
  };
  const states = new StackStateReader(db as never, world.reader, {
    decrypt: unseal,
  } as never);
  const names = new ActionSubjectNames(db as never, states);
  const binding = {
    projectId: PROJECT,
    stackId: STACK_ID,
    instanceId: INSTANCE_ID,
  };
  const taken = (action: string, body?: unknown) =>
    names.covered(action, binding, body);
  return {
    ...world,
    row,
    down,
    db,
    binding,
    names,
    states,
    taken,
    /** An instance of pull request 7, as Flui makes one. */
    preview(more: Partial<StackInstanceEntity> = {}) {
      tables.instances.push({
        id: INSTANCE_ID,
        stackId: STACK_ID,
        projectId: PROJECT,
        clusterId: 'c1',
        originKey: 'pull-request:900:7',
        origin: {
          via: 'pull_request',
          pullRequest: { repository: 'acme/shop', number: 7 },
        },
        versions: [{ component: 'api', from: 'pull_request', ref: '7' }],
        realData: null,
        settings: null,
        cleaningSince: null,
        expiresAt: new Date('2027-01-10T10:00:00Z'),
        ...more,
      } as StackInstanceEntity);
    },
    async risks(
      { action, risks }: ActionCycleDecl,
      body?: unknown,
    ): Promise<ActionRisk[] | undefined> {
      return toldOf({ risks }, body, await taken(action, body)).risks;
    },
  };
}

/** What the actions of a controller declare, by route. Those that only look are left out. */
export const declsOf = (
  ...controllers: Array<{ prototype: object }>
): Array<{ decl: ActionCycleDecl; prototype: object; handler: string }> =>
  controllers.flatMap(({ prototype }) =>
    Object.getOwnPropertyNames(prototype).flatMap((handler) => {
      const decl: ActionCycleDecl | undefined = Reflect.getMetadata(
        ACTION_CYCLE_KEY,
        (prototype as Record<string, object>)[handler],
      );
      return decl && decl.dryRun?.({}) !== true
        ? [{ decl, prototype, handler }]
        : [];
    }),
  );
