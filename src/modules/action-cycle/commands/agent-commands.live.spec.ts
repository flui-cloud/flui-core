import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { ApiKeyEntity } from '../../auth/entities/api-key.entity';
import { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { entities } from '../../../config/entities';
import { ActionAttempt } from '../action-cycle.service';
import { ActionCycleService } from '../action-cycle.service';
import { ActionProposalEntity } from '../entities/action-proposal.entity';
import { AgentCommandEntity } from '../entities/agent-command.entity';
import { AgentConcessionEntity } from '../entities/agent-concession.entity';
import { ActionCycleEvents } from './action-cycle.events';
import { CommandExecutorService } from './command-executor.service';
import { CommandObserverService } from './command-observer.service';
import { CommandSealerService } from './command-sealer.service';
import {
  CommandTargetService,
  targetStatements,
} from './command-target.service';

/**
 * The parts a table in memory cannot vouch for: row locks, partial indexes and
 * the statements written by hand. Runs only against a database named for it,
 * with every migration applied and nothing in it worth keeping.
 */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;

live('approved commands on Postgres', () => {
  let db: DataSource;
  const owner = randomUUID();
  const ran: string[] = [];
  const action = 'POST /applications/:id/deploy';

  /** One copy of the API; two of them share nothing but the database. */
  const copy = () => {
    const repo = <T extends object>(e: new () => T) => db.getRepository(e);
    const sealer = new CommandSealerService({
      encrypt: (t: string) => Buffer.from(t).toString('base64'),
      decrypt: (t: string) => Buffer.from(t, 'base64').toString(),
    } as never);
    const catalog = {
      get: () => ({ decl: { action } }),
      check: () => Promise.resolve(),
      run: async (
        _a: string,
        _args: unknown,
        c: { commandId: string; onDispatch: () => Promise<void> },
      ) => {
        await c.onDispatch();
        ran.push(c.commandId);
        await new Promise((go) => setTimeout(go, 20));
        return { ok: true };
      },
    } as never;
    const principals = {
      keyName: () => Promise.resolve(undefined),
      resolve: () => Promise.resolve({ userId: owner }),
    } as never;
    const targets = {
      describe: () => Promise.resolve(null),
      read: () => Promise.resolve(null),
    } as never;
    const events = new ActionCycleEvents();
    const executor = new CommandExecutorService(
      repo(AgentCommandEntity),
      repo(ActionProposalEntity),
      repo(AgentConcessionEntity),
      db,
      catalog,
      principals,
      targets,
      sealer,
      new CommandObserverService(
        repo(InfrastructureOperationEntity),
        db,
        {} as never,
        catalog,
        {} as never,
      ),
      events,
    );
    const service = new ActionCycleService(
      repo(ActionProposalEntity),
      repo(AgentConcessionEntity),
      repo(InfrastructureOperationEntity),
      repo(AgentCommandEntity),
      { get: () => 'https://console.test' } as never,
      sealer,
      targets,
      catalog,
      executor,
      principals,
      events,
    );
    return { service, executor };
  };

  const attempt = (over: Partial<ActionAttempt> = {}): ActionAttempt => ({
    decl: {
      action,
      bind: ['id'],
      sentence: 'deploy {id}',
      outcome: 'returned',
    },
    ownerUserId: owner,
    keyId: 'key-1',
    method: 'POST',
    path: '/applications/app-1/deploy',
    params: { id: randomUUID() },
    ...over,
  });
  const ask = async (
    service: ActionCycleService,
    what: ActionAttempt,
  ): Promise<string> => {
    try {
      await service.authorize(what);
    } catch (error) {
      return (error as { response: { proposalId: string } }).response
        .proposalId;
    }
    throw new Error('not asked');
  };
  const command = (proposalId: string) =>
    db.getRepository(AgentCommandEntity).findOneByOrFail({ proposalId });

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      entities: [...entities],
      synchronize: false,
      extra: { max: 20 },
    }).initialize();
  });
  afterAll(async () => {
    await db.getRepository(ActionProposalEntity).delete({ ownerUserId: owner });
    await db
      .getRepository(AgentConcessionEntity)
      .delete({ ownerUserId: owner });
    await db.destroy();
  });

  it('reads every kind of target from the real tables', async () => {
    for (const sql of targetStatements()) {
      await expect(db.query(sql, [randomUUID()])).resolves.toEqual([]);
    }
    const targets = new CommandTargetService(db);
    await expect(
      targets.read('POST /applications/:id/rollback', {
        params: { id: randomUUID() },
        query: {},
        body: { revisionNumber: 3 },
      }),
    ).resolves.toBeNull();
    await expect(
      targets['releaseAskedFor'](randomUUID(), { buildId: randomUUID() }),
    ).resolves.toEqual({ 'image it goes back to': null });
  });

  it('asks once when the same call arrives many times together', async () => {
    const what = attempt();
    const ids = await Promise.all(
      Array.from({ length: 8 }, () => ask(copy().service, what)),
    );
    expect(new Set(ids).size).toBe(1);
  });

  it('takes one answer out of eight, from two copies of the API', async () => {
    const [a, b] = [copy(), copy()];
    const id = await ask(a.service, attempt());
    const answers = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        (i % 2 ? a : b).service.decideProposal(
          id,
          { userId: owner },
          i % 3 ? 'once' : 'deny',
        ),
      ),
    );
    await Promise.all([a.executor.idle(), b.executor.idle()]);
    expect(answers.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const row = await db
      .getRepository(ActionProposalEntity)
      .findOneByOrFail({ id });
    const commands = await db
      .getRepository(AgentCommandEntity)
      .countBy({ proposalId: id });
    expect(commands).toBe(row.status === 'APPROVED' ? 1 : 0);
  });

  it('starts each command once with two copies sweeping', async () => {
    const [a, b] = [copy(), copy()];
    a.executor.kick = () => Promise.resolve();
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      const id = await ask(a.service, attempt());
      await a.service.decideProposal(id, { userId: owner }, 'once');
      ids.push((await command(id)).id);
    }
    for (let round = 0; round < 6; round++) {
      await Promise.all([a.executor.sweep(), b.executor.sweep()]);
      await Promise.all([a.executor.idle(), b.executor.idle()]);
    }
    expect(ran.filter((id) => ids.includes(id)).sort()).toEqual(ids.sort());
    const statuses = await db
      .getRepository(AgentCommandEntity)
      .createQueryBuilder('c')
      .select('c.status', 'status')
      .where('c.id IN (:...ids)', { ids })
      .getRawMany();
    expect(new Set(statuses.map((s) => s.status))).toEqual(
      new Set(['SUCCEEDED']),
    );
  });

  it('runs a named call once under a standing permission, however many arrive', async () => {
    const [a, b] = [copy(), copy()];
    const what = attempt();
    const id = await ask(a.service, what);
    await a.service.decideProposal(id, { userId: owner }, 'always');
    await a.executor.idle();
    const before = ran.length;
    const named = { ...what, operationKey: `nightly-${randomUUID()}` };
    await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        (i % 2 ? a : b).service.authorize(named),
      ),
    );
    await Promise.all([a.executor.idle(), b.executor.idle()]);
    expect(ran.length - before).toBe(1);
    await expect(b.service.authorize(named)).resolves.toMatchObject({
      replay: { value: { ok: true } },
    });
  });

  it('starts what is waiting before it looks again at what already runs', async () => {
    const one = copy();
    one.executor.kick = () => Promise.resolve();
    const old = await ask(one.service, attempt());
    await one.service.decideProposal(old, { userId: owner }, 'once');
    const older = await command(old);
    await db.getRepository(AgentCommandEntity).update(older.id, {
      status: 'OBSERVING',
      dispatchedAt: new Date(),
      leaseUntil: new Date(Date.now() - 60_000),
    });
    const fresh = await ask(one.service, attempt());
    await one.service.decideProposal(fresh, { userId: owner }, 'once');
    const first = await one.executor['claim']();
    expect(first?.proposalId).toBe(fresh);
    const second = await one.executor['claim']();
    expect(second?.proposalId).toBe(old);
    await db
      .getRepository(AgentCommandEntity)
      .delete([older.id, first?.id as string]);
  });

  it('reopens a lapsed request once, whoever comes first', async () => {
    const { service } = copy();
    const what = attempt();
    const id = await ask(service, what);
    await db
      .getRepository(ActionProposalEntity)
      .update(id, { expiresAt: new Date(Date.now() - 1000) });
    const ids = await Promise.all(
      Array.from({ length: 6 }, () => ask(copy().service, what)),
    );
    expect(new Set(ids)).toEqual(new Set([id]));
    const row = await service.ownProposal(id, owner);
    expect(row.expiresAt?.getTime()).toBeGreaterThan(Date.now());
  });

  it('never returns the sealed arguments from an ordinary read', async () => {
    const { service } = copy();
    const id = await ask(service, attempt({ body: { password: 'x' } }));
    const row = await service.ownProposal(id, owner);
    expect(row).not.toHaveProperty('argumentsSealed');
    expect(row.parameters).toEqual([
      { name: 'password', value: 'hidden', in: 'body' },
    ]);
  });

  it('has the tables the entities describe', async () => {
    await expect(
      db.getRepository(ApiKeyEntity).findOneBy({ id: randomUUID() }),
    ).resolves.toBeNull();
    const sql = await db.driver.createSchemaBuilder().log();
    const ours = sql.upQueries
      .map((q) => q.query)
      .filter((q) =>
        /"(agent_commands|agent_concessions|action_proposals|web_sessions|web_sign_ins)"/.test(
          q,
        ),
      )
      .filter((q) => /CREATE TABLE|ADD "|DROP COLUMN|ALTER COLUMN/.test(q));
    expect(ours).toEqual([]);
  });
});
