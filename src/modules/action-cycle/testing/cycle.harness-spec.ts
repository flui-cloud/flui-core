import { FindOperator } from 'typeorm';
import type { WorkloadState } from '../commands/workload-watch';
import { ActionCycleService } from '../action-cycle.service';
import { ActionCycleEvents } from '../commands/action-cycle.events';
import { CommandExecutorService } from '../commands/command-executor.service';
import {
  CommandObserverService,
  Observation,
} from '../commands/command-observer.service';
import { CommandSealerService } from '../commands/command-sealer.service';
import type { CommandArguments, CommandTarget } from '../commands/command.core';
import type { DelegatedCommand } from '../commands/delegated-command';
import type { ActionCycleDecl } from '../action-cycle.decorator';
import { ActionProposalEntity } from '../entities/action-proposal.entity';
import { AgentConcessionEntity } from '../entities/agent-concession.entity';
import { AgentCommandEntity } from '../entities/agent-command.entity';

type Row = Record<string, any>;

function holds(expected: unknown, actual: any): boolean {
  if (!(expected instanceof FindOperator)) return actual === expected;
  const value = expected.value as any;
  switch (expected.type) {
    case 'isNull':
      return actual === null || actual === undefined;
    case 'not':
      return !holds(value, actual);
    case 'in':
      return (value as unknown[]).includes(actual);
    case 'moreThanOrEqual':
      return actual >= value;
    case 'lessThan':
      return actual < value;
    default:
      throw new Error(`the test store does not know ${expected.type}`);
  }
}

export class MemoryRepo<T = Row> {
  rows: Row[] = [];
  private seq = 0;
  manager: { transaction: (work: (m: any) => Promise<unknown>) => unknown };

  constructor(
    private readonly name: string,
    private readonly unique: string[] = [],
  ) {}

  create(partial: Row): Row {
    return { ...partial };
  }

  save(entity: Row): Promise<T> {
    for (const column of this.unique) {
      const twin = this.rows.find(
        (r) => r[column] === entity[column] && r.id !== entity.id,
      );
      if (twin) {
        return Promise.reject(
          Object.assign(new Error('duplicate'), { code: '23505' }),
        );
      }
    }
    const kept = entity.id && this.rows.find((r) => r.id === entity.id);
    if (kept) {
      Object.assign(kept, entity);
      return Promise.resolve(entity as T);
    }
    entity.id ??= `${this.name}-${++this.seq}`;
    entity.createdAt ??= new Date();
    this.rows.push({ ...entity });
    return Promise.resolve(entity as T);
  }

  private matching(where?: Row | Row[]): Row[] {
    const clauses = where ? [where].flat() : [{}];
    return this.rows.filter((row) =>
      clauses.some((clause) =>
        Object.entries(clause).every(([k, v]) => holds(v, row[k])),
      ),
    );
  }

  /** Copies, as a database gives: holding a row is not holding the table. */
  find(options?: { where?: Row | Row[] }): Promise<T[]> {
    return Promise.resolve(
      this.matching(options?.where).map((row) => ({ ...row })) as T[],
    );
  }

  async findOne(options: { where: Row }): Promise<T | null> {
    return (await this.find(options)).at(-1) ?? null;
  }

  update(criteria: string | Row, patch: Row): Promise<{ affected: number }> {
    const hits = this.matching(
      typeof criteria === 'string' ? { id: criteria } : criteria,
    );
    for (const row of hits) Object.assign(row, patch);
    return Promise.resolve({ affected: hits.length });
  }

  createQueryBuilder() {
    let id: string;
    const row = () => this.rows.find((r) => r.id === id);
    const builder = {
      addSelect: () => builder,
      select: () => builder,
      where: (_sql: string, values: { id: string }) => {
        id = values.id;
        return builder;
      },
      getOne: () => Promise.resolve(row() ? { ...row() } : null),
      getRawOne: () =>
        Promise.resolve({ sealed: row()?.argumentsSealed ?? null }),
    };
    return builder;
  }
}

/** Understands the four statements the executor writes, and refuses any other. */
export class MemoryCommandsDb {
  constructor(private readonly commands: MemoryRepo) {}

  query(sql: string, values: any[]): Promise<unknown> {
    const now = Date.now();
    const lease = (seconds: number) => new Date(now + seconds * 1000);
    if (/SKIP LOCKED/.test(sql)) {
      const [token, seconds, id] = values;
      const free = (r: Row) =>
        !r.leaseUntil || (r.leaseUntil as Date).getTime() < now;
      const row = this.commands.rows.find(
        (r) =>
          (id === undefined || r.id === id) &&
          (r.status === 'AUTHORIZED' ||
            (['RUNNING', 'OBSERVING'].includes(r.status) && free(r)) ||
            (sql.includes(`'UNCERTAIN'`) && r.status === 'UNCERTAIN')),
      );
      if (!row) return Promise.resolve([[], 0]);
      Object.assign(row, {
        claimToken: token,
        leaseUntil: lease(seconds),
        status: row.status === 'AUTHORIZED' ? 'RUNNING' : row.status,
      });
      return Promise.resolve([[{ id: row.id }], 1]);
    }
    const row = this.commands.rows.find(
      (r) => r.id === values[0] && r.claimToken === values[1],
    );
    if (/SET "dispatchedAt"/.test(sql)) {
      const may =
        row &&
        row.status === values[2] &&
        !row.dispatchedAt &&
        row.consentExpiresAt.getTime() > now;
      if (!may) return Promise.resolve([[], 0]);
      row.dispatchedAt = new Date(now);
      return Promise.resolve([[{ id: row.id }], 1]);
    }
    if (/SET "leaseUntil"/.test(sql)) {
      if (row && !(sql.includes('NULL') && row.dispatchedAt)) {
        row.leaseUntil = lease(values[2]);
        if (sql.includes('"claimToken" = NULL')) row.claimToken = null;
      }
      return Promise.resolve([[], row ? 1 : 0]);
    }
    throw new Error(`the test store does not know: ${sql}`);
  }
}

export type Route = (
  args: CommandArguments,
  command: DelegatedCommand,
) => unknown;

/**
 * The cycle and its executor, real, over tables kept in memory. `route` stands
 * for the operation an approval carries out, and records each time it really ran.
 */
export function buildCycle(
  options: {
    decls?: ActionCycleDecl[];
    route?: Route;
    subjectNames?: unknown;
    /** What a request is about; the world's own target without it. */
    targets?: unknown;
    /** Off, a yes is written down and nothing starts it. */
    execute?: boolean;
  } = {},
) {
  const proposals = new MemoryRepo('proposal');
  const concessions = new MemoryRepo('concession');
  const commands = new MemoryRepo('command', ['proposalId']);
  const operations = new MemoryRepo('operation');
  let turn: Promise<unknown> = Promise.resolve();
  proposals.manager = {
    transaction: (work) => {
      const mine = turn.then(async () => {
        const repos = [proposals, concessions, commands];
        const before = repos.map((r) => r.rows.map((row) => ({ ...row })));
        try {
          return await work({
            getRepository: (entity: unknown) =>
              new Map<unknown, MemoryRepo>([
                [ActionProposalEntity, proposals],
                [AgentConcessionEntity, concessions],
                [AgentCommandEntity, commands],
              ]).get(entity),
          });
        } catch (error) {
          repos.forEach((r, i) => (r.rows = before[i]));
          throw error;
        }
      });
      turn = mine.catch(() => undefined);
      return mine;
    },
  };

  const ran: { action: string; args: CommandArguments; commandId: string }[] =
    [];
  const decls = new Map((options.decls ?? []).map((d) => [d.action, d]));
  const route: { run: Route; check: (body: unknown) => void } = {
    run: options.route ?? (() => ({ ok: true })),
    check: () => undefined,
  };
  const catalog = {
    get: (action: string) => ({ decl: decls.get(action) ?? { action } }),
    check: (_action: string, body: unknown) =>
      Promise.resolve().then(() => route.check(body)),
    run: async (
      action: string,
      args: CommandArguments,
      command: DelegatedCommand,
    ) => {
      await command.onDispatch();
      ran.push({ action, args, commandId: command.commandId });
      return route.run(args, command);
    },
  };
  const world: {
    target: CommandTarget | null;
    workload: WorkloadState;
    watched: Observation;
    principal: (requester: { userId: string }) => unknown;
  } = {
    target: null,
    workload: { settled: true, desired: 1, ready: 1, updated: 1, outdated: 0 },
    watched: { state: 'waiting', says: 'In progress.' },
    principal: (requester) => ({ userId: requester.userId }),
  };
  const targets = options.targets ?? {
    describe: () => Promise.resolve(world.target),
    read: () => Promise.resolve(world.target),
  };
  const principals = {
    keyName: () => Promise.resolve('Laptop'),
    resolve: (requester: { userId: string }) =>
      Promise.resolve().then(() => world.principal(requester)),
  };
  const sealer = new CommandSealerService({
    encrypt: (text: string) => Buffer.from(text).toString('base64'),
    decrypt: (text: string) => Buffer.from(text, 'base64').toString(),
  } as never);
  const events = new ActionCycleEvents();
  const db = new MemoryCommandsDb(commands);
  const observer = new CommandObserverService(
    operations as never,
    db as never,
    {
      get: () => ({ look: () => Promise.resolve(world.workload) }),
    } as never,
    catalog as never,
    { look: () => Promise.resolve(world.watched) } as never,
  );
  const executor = new CommandExecutorService(
    commands as never,
    proposals as never,
    concessions as never,
    db as never,
    catalog as never,
    principals as never,
    targets as never,
    sealer,
    observer,
    events,
  );
  if (options.execute === false) {
    executor.kick = () => Promise.resolve();
  }
  const service = new ActionCycleService(
    proposals as never,
    concessions as never,
    operations as never,
    commands as never,
    { get: () => 'https://console.test' } as never,
    sealer,
    targets as never,
    catalog as never,
    executor,
    principals as never,
    events,
    options.subjectNames as never,
  );
  service.repeatWaitMs = 0;
  return {
    service,
    executor,
    events,
    sealer,
    proposals,
    concessions,
    commands,
    operations,
    ran,
    route,
    world,
  };
}

export type CycleHarness = ReturnType<typeof buildCycle>;
