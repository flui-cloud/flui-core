import { randomUUID } from 'node:crypto';
import { DataSource, IsNull } from 'typeorm';
import { ActionCycleEvents } from '../action-cycle/commands/action-cycle.events';
import { WithdrawRequestsService } from '../action-cycle/commands/withdraw-requests.service';
import { ActionProposalEntity } from '../action-cycle/entities/action-proposal.entity';
import { ApiKeyEntity } from '../auth/entities/api-key.entity';
import { ApiKeyService } from '../auth/services/api-key.service';
import { InboxNote } from '../inbox/inbox.core';
import { entities } from '../../config/entities';
import { OperatorRunEntity } from './entities/operator-run.entity';
import { OperatorEntity } from './entities/operator.entity';
import { OperatorControlService } from './operator-control.service';
import { OperatorNewsService } from './operator-news.service';
import { OperatorQueueService } from './operator-queue.service';
import { OperatorWatchService } from './operator-watch.service';

jest.mock('@kubernetes/client-node', () => ({}));

/** Counting, partial indexes and one choice at a time only mean something on the real schema. */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;

live('Operators on Postgres', () => {
  let db: DataSource;
  let keys: ApiKeyService;
  let control: OperatorControlService;
  const ada = randomUUID();
  const project = randomUUID();
  const cluster = randomUUID();
  const shop = randomUUID();
  const blog = randomUUID();
  const other = randomUUID();

  const runs = () => db.getRepository(OperatorRunEntity);
  const operators = () => db.getRepository(OperatorEntity);

  /** One copy of the API, whose runs last until they are let go. */
  const copy = () => {
    const started: string[] = [];
    const told: InboxNote[] = [];
    const held: Array<() => void> = [];
    const news = new OperatorNewsService(runs(), {
      put: (note: InboxNote) => Promise.resolve(void told.push(note)),
    } as never);
    const runner = {
      stop: () => undefined,
      carryOut: async (run: OperatorRunEntity) => {
        started.push(run.id);
        await new Promise<void>((go) => held.push(go));
        await runs().update(
          { id: run.id, claimToken: run.claimToken! },
          { status: 'done', claimToken: null, finishedAt: new Date() },
        );
      },
    };
    const queue = new OperatorQueueService(runs(), db, runner as never, news);
    const watch = new OperatorWatchService(runs(), control, queue);
    const finish = async () => {
      held.splice(0).forEach((go) => go());
      await queue.idle();
    };
    return { queue, watch, started, told, finish };
  };

  const operator = async (
    over: Partial<OperatorEntity> = {},
    apps = [shop],
  ) => {
    const { entity } = await keys.generateApiKey(
      'op',
      ada,
      undefined,
      ['x'],
      apps,
    );
    await keys.disarm(entity.id);
    return operators().save(
      operators().create({
        ownerUserId: ada,
        keyId: entity.id,
        name: 'On call',
        watches: ['crash', 'alert'],
        actions: ['restart'],
        runsPerDay: 20,
        tokensPerDay: 300_000,
        triesPerProblem: 2,
        pauseMinutes: 30,
        activeSince: new Date(Date.now() - 3_600_000),
        ...over,
      }),
    );
  };
  const crash = async (app = shop, category = 'oom_killed') => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO crash_diagnoses (id, "applicationId", "podName", category, severity, title, explanation, "suggestedAction")
       VALUES ($1, $2, 'p', $3, 'critical', 'It ran out of memory', 'Killed', '{}')`,
      [id, app, category],
    );
    return id;
  };
  const alert = async (app: string, name = 'HighErrors') => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO alert_events (id, fingerprint, "startsAt", "lastSeenAt", status, alertname, severity, "applicationId", annotations)
       VALUES ($1, $2, now(), now(), 'firing', $3, 'warning', $4, '{"summary":"Many errors"}')`,
      [id, id.slice(0, 30), name, app],
    );
    return id;
  };
  const of = (o: OperatorEntity) =>
    runs().find({ where: { operatorId: o.id }, order: { createdAt: 'ASC' } });
  const allEndedLongAgo = () =>
    db.query(
      `UPDATE agent_operator_runs SET "finishedAt" = now() - interval '2 hours' WHERE "ownerUserId" = $1 AND "finishedAt" IS NOT NULL`,
      [ada],
    );
  const asks = async (
    run: OperatorRunEntity,
    over: Partial<ActionProposalEntity>,
  ) => {
    const repo = db.getRepository(ActionProposalEntity);
    const op = await operators().findOneByOrFail({ id: run.operatorId });
    const proposal = await repo.save(
      repo.create({
        ownerUserId: ada,
        keyId: op.keyId,
        action: 'POST /applications/:id/restart',
        argsDigest: randomUUID(),
        sentence: 'restart shop',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 600_000),
        ...over,
      }),
    );
    await runs().update({ id: run.id }, { requestId: proposal.id });
    return proposal;
  };

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      entities: [...entities],
      synchronize: false,
      extra: { max: 20 },
    }).initialize();
    keys = new ApiKeyService(db.getRepository(ApiKeyEntity));
    control = new OperatorControlService(
      operators(),
      new WithdrawRequestsService(
        db.getRepository(ActionProposalEntity),
        new ActionCycleEvents(),
      ),
      db,
    );
    await db.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
      ada,
      `${ada}@example.test`,
    ]);
    await db.query(
      `INSERT INTO projects (id, name, slug) VALUES ($1, 'P', $2)`,
      [project, `p-${project}`],
    );
    await db.query(
      `INSERT INTO infrastructure_clusters (id, name, provider, region, "nodeSize", "k3sTokenEncrypted") VALUES ($1, $2, 'hetzner', 'fsn1', 'cpx22', 'x')`,
      [cluster, `c-${cluster}`],
    );
    for (const [id, name, inProject] of [
      [shop, 'shop', null],
      [blog, 'blog', project],
      [other, 'other', null],
    ]) {
      await db.query(
        `INSERT INTO applications (id, category, name, slug, "clusterId", "userId", "sourceType", "sourceConfig", "k8sNamespace", "projectId")
         VALUES ($1, 'user', $2, $3, $4, $5, 'docker_image', '{}', 'x', $6)`,
        [id, name, `${name}-${id}`, cluster, ada, inProject],
      );
    }
  });

  const clean = async () => {
    await db.query(`DELETE FROM agent_operators WHERE "ownerUserId" = $1`, [
      ada,
    ]);
    await db.query(`DELETE FROM agent_commands WHERE "ownerUserId" = $1`, [
      ada,
    ]);
    await db.query(`DELETE FROM action_proposals WHERE "ownerUserId" = $1`, [
      ada,
    ]);
    await db.query(`DELETE FROM inference_usage_events WHERE "userId" = $1`, [
      ada,
    ]);
    await db.query(`DELETE FROM api_keys WHERE "userId" = $1`, [ada]);
    for (const table of ['crash_diagnoses', 'alert_events']) {
      await db.query(`DELETE FROM ${table} WHERE "applicationId" = ANY($1)`, [
        [shop, blog, other],
      ]);
    }
    await db.query(`UPDATE users SET "blockedAt" = NULL WHERE id = $1`, [ada]);
  };
  beforeEach(clean);
  afterAll(async () => {
    if (!db) return;
    await clean();
    await db.query(`DELETE FROM applications WHERE "clusterId" = $1`, [
      cluster,
    ]);
    await db.query(`DELETE FROM infrastructure_clusters WHERE id = $1`, [
      cluster,
    ]);
    await db.query(`DELETE FROM projects WHERE id = $1`, [project]);
    await db.query(`DELETE FROM users WHERE id = $1`, [ada]);
    await db.destroy();
  });

  it('starts once for a problem told many times, by two copies at the same moment', async () => {
    const op = await operator();
    await crash();
    const [one, two] = [copy(), copy()];
    await Promise.all([
      one.watch.sweep(),
      two.watch.sweep(),
      one.queue.drain(),
    ]);
    await one.watch.sweep();
    expect([...one.started, ...two.started]).toHaveLength(1);
    expect(await of(op)).toHaveLength(1);
    await Promise.all([one.finish(), two.finish()]);
  });

  it('looks only at what its key reaches, by application or by project', async () => {
    const op = await operator({}, [blog]);
    await db.query(
      `UPDATE api_keys SET "applicationIds" = NULL, "projectIds" = $1 WHERE id = $2`,
      [project, op.keyId],
    );
    await crash(shop);
    await crash(blog);
    await alert(other);
    const { watch, finish } = copy();
    await watch.sweep();
    expect((await of(op)).map((r) => r.applicationId)).toEqual([blog]);
    await finish();
  });

  it('ignores what happened before it was made, and what it was not told to watch', async () => {
    const op = await operator({ activeSince: new Date(Date.now() + 60_000) });
    const crashesOnly = await operator({ watches: ['crash'] });
    await crash();
    await alert(shop);
    const { watch, finish } = copy();
    await watch.sweep();
    expect(await of(op)).toHaveLength(0);
    expect((await of(crashesOnly)).map((r) => r.trigger.kind)).toEqual([
      'crash',
    ]);
    await finish();
  });

  it('lets two Operators on one application work one after the other, counted together', async () => {
    const [first, second] = [await operator(), await operator()];
    await crash();
    const { watch, queue, started, finish, told } = copy();
    await watch.sweep();
    expect(started).toHaveLength(1);
    await finish();
    await queue.drain();
    expect(started).toHaveLength(2);
    await finish();

    await allEndedLongAgo();
    await crash();
    await watch.sweep();
    await finish();
    await queue.drain();
    await finish();
    expect(started).toHaveLength(4);

    await allEndedLongAgo();
    await crash();
    await watch.sweep();
    expect(started).toHaveLength(4);
    const all = [...(await of(first)), ...(await of(second))];
    expect(all.filter((r) => r.reason === 'gave_up')).toHaveLength(2);
    expect(told.map((n) => n.body)).toContain(
      'The problem came back after every try. It needs you.',
    );
  });

  it('counts no try for a run that never looked', async () => {
    const stranger = await operator({ triesPerProblem: 5 });
    const own = await operator({ triesPerProblem: 1 });
    await crash();
    const { watch, queue, started, finish } = copy();
    await watch.sweep();
    await finish();
    await queue.drain();
    await finish();
    await runs().update(
      { operatorId: stranger.id },
      { status: 'failed', reason: 'no_access' },
    );
    await runs().update(
      { operatorId: own.id },
      { status: 'failed', reason: 'no_model' },
    );
    await allEndedLongAgo();
    await crash();
    await watch.sweep();
    await finish();
    await queue.drain();
    await finish();
    expect(started).toHaveLength(4);
  });

  it('starts nothing for what happened before it last looked', async () => {
    const op = await operator();
    await crash();
    await crash();
    await crash();
    const { watch, started, finish } = copy();
    await watch.sweep();
    await finish();
    await allEndedLongAgo();
    await watch.sweep();
    expect(started).toHaveLength(1);
    expect(await of(op)).toHaveLength(1);
  });

  it('does not let a long queue hide the runs of others', async () => {
    const busy = await operator({ runsPerDay: 100 });
    await runs().save(
      Array.from({ length: 230 }, (_, i) =>
        runs().create({
          operatorId: busy.id,
          ownerUserId: ada,
          applicationId: shop,
          eventKey: `crash:${i}`,
          problemKey: `crash:${i}`,
          status: 'queued',
          createdAt: new Date(Date.now() - 3_600_000),
          trigger: { kind: 'person', title: 'x' },
        }),
      ),
    );
    const quiet = await operator({}, [other]);
    await crash(other);
    const { watch, started, finish } = copy();
    await watch.sweep();
    const [run] = await of(quiet);
    expect(started).toContain(run.id);
    await finish();
  });

  it('leaves nothing in line for one that is suspended, even what was left half way', async () => {
    const op = await operator();
    await crash();
    const { watch, queue, started, finish } = copy();
    await watch.sweep();
    await control.suspend(op, 'person');
    await db.query(
      `UPDATE agent_operator_runs SET "leaseUntil" = now() - interval '1 minute' WHERE "operatorId" = $1`,
      [op.id],
    );
    await copy().queue.drain();
    expect(await of(op)).toMatchObject([
      { status: 'cancelled', reason: 'suspended' },
    ]);
    await control.resume(op);
    await queue.drain();
    expect(started).toHaveLength(1);
    await finish();
  });

  it('does not chase an alarm its own change brings back', async () => {
    const op = await operator({ triesPerProblem: 3 });
    const { watch, queue, started, finish } = copy();
    await crash();
    await watch.sweep();
    await finish();
    const [run] = await of(op);
    const proposal = await asks(run, {
      status: 'APPROVED',
      decidedAt: new Date(),
    });
    await db.query(
      `INSERT INTO agent_commands ("proposalId", "ownerUserId", action, status, "finishedAt", "grantId", "consentExpiresAt")
       VALUES ($1, $2, 'x', 'SUCCEEDED', now(), 'g', now())`,
      [proposal.id, ada],
    );
    await db.query(
      `UPDATE agent_operator_runs SET "finishedAt" = now() - interval '2 hours' WHERE id = $1`,
      [run.id],
    );
    await crash();
    await watch.sweep();
    expect(started).toHaveLength(1);
    await db.query(
      `UPDATE agent_commands SET "finishedAt" = now() - interval '31 minutes' WHERE "proposalId" = $1`,
      [proposal.id],
    );
    await queue.drain();
    expect(started).toHaveLength(2);
    await finish();
  });

  it('waits while a change waits for an answer, and does not ask again after a no', async () => {
    const op = await operator();
    const { watch, queue, started, finish } = copy();
    await crash();
    await watch.sweep();
    await finish();
    const [run] = await of(op);
    const proposal = await asks(run, {});
    await allEndedLongAgo();
    await crash();
    await watch.sweep();
    expect(started).toHaveLength(1);
    await db
      .getRepository(ActionProposalEntity)
      .update({ id: proposal.id }, { status: 'DENIED', decidedAt: new Date() });
    await queue.drain();
    expect(started).toHaveLength(1);
    expect((await of(op)).at(-1)).toMatchObject({
      status: 'skipped',
      reason: 'refused_before',
    });
  });

  it('forgets a problem that ended while it waited', async () => {
    const op = await operator();
    await alert(shop);
    const { watch, queue, finish, started } = copy();
    const busy = await operator({}, [shop]);
    await watch.sweep();
    expect(started).toHaveLength(1);
    await db.query(
      `UPDATE alert_events SET status = 'resolved' WHERE "applicationId" = $1`,
      [shop],
    );
    await finish();
    await queue.drain();
    expect(started).toHaveLength(1);
    expect(
      [...(await of(op)), ...(await of(busy))].map((r) => r.reason).sort(),
    ).toEqual(['over', null].sort());
  });

  it('keeps to the limits of the day and to two runs at once in the installation', async () => {
    const [a, b, c] = [
      await operator({}, [shop]),
      await operator({}, [blog]),
      await operator({}, [other]),
    ];
    const spent = await operator({ tokensPerDay: 10_000 }, [shop]);
    await db.query(
      `INSERT INTO inference_usage_events ("userId", model, endpoint, surface, "promptTokens") VALUES ($1, 'm', 'e', $2, 10000)`,
      [ada, `operator:${spent.id}`],
    );
    const { watch, started, finish, queue } = copy();
    await Promise.all([crash(shop), crash(blog), crash(other)]);
    await watch.sweep();
    expect(started).toHaveLength(2);
    await finish();
    await queue.drain();
    expect(started).toHaveLength(3);
    expect((await of(spent))[0].reason).toBe('budget');
    await finish();
    for (const op of [a, b, c]) expect((await of(op))[0].status).toBe('done');
  });

  it('is known by its key', async () => {
    const op = await operator();
    const { entity } = await keys.generateApiKey('mine', ada);
    expect(await keys.isLent(op.keyId)).toBe(true);
    expect(await keys.isLent(entity.id)).toBe(false);
  });

  it('stops where it is when it is suspended, and takes nothing up from before', async () => {
    const op = await operator();
    const { watch, queue, started, finish } = copy();
    const secret = (await keys.arm(op.keyId))!;
    expect(await keys.findValid(secret)).not.toBeNull();
    const [asked] = await runs().save([
      runs().create({
        operatorId: op.id,
        ownerUserId: ada,
        applicationId: blog,
        eventKey: 'old',
        problemKey: 'old',
        trigger: { kind: 'person', title: 'x' },
        status: 'asked',
      }),
      runs().create({
        operatorId: op.id,
        ownerUserId: ada,
        applicationId: shop,
        eventKey: 'waiting',
        problemKey: 'waiting',
        trigger: { kind: 'person', title: 'x' },
      }),
    ]);
    const proposal = await asks(asked, {});

    expect(await control.suspend(op, 'person')).toEqual({
      cancelled: 1,
      withdrawn: 1,
    });
    expect(await keys.findValid(secret)).toBeNull();
    expect(await keys.arm(op.keyId)).toBeNull();
    await crash();
    await watch.sweep();
    await queue.drain();
    expect(started).toHaveLength(0);
    expect(
      await db.query(
        `SELECT status, "argumentsSealed" FROM action_proposals WHERE id = $1`,
        [proposal.id],
      ),
    ).toEqual([{ status: 'EXPIRED', argumentsSealed: null }]);

    await control.resume(await operators().findOneByOrFail({ id: op.id }));
    await watch.sweep();
    expect(started).toHaveLength(0);
    await crash();
    await watch.sweep();
    expect(started).toHaveLength(1);
    await finish();
  });

  it('stops with its owner, and goes to nobody else', async () => {
    const [op, taken] = [await operator(), await operator()];
    await db.query(`UPDATE api_keys SET revoked = true WHERE id = $1`, [
      taken.keyId,
    ]);
    const { watch, started } = copy();
    await watch.sweep();
    expect(await operators().findOneByOrFail({ id: taken.id })).toMatchObject({
      suspendedReason: 'key_revoked',
    });
    await db.query(`UPDATE users SET "blockedAt" = now() WHERE id = $1`, [ada]);
    await crash();
    await watch.sweep();
    expect(started).toHaveLength(0);
    expect(await operators().findOneByOrFail({ id: op.id })).toMatchObject({
      ownerUserId: ada,
      suspendedReason: 'owner_blocked',
    });
    await db.query(`UPDATE users SET "blockedAt" = NULL WHERE id = $1`, [ada]);
    await watch.sweep();
    expect(
      await operators().countBy({ ownerUserId: ada, suspendedAt: IsNull() }),
    ).toBe(0);
  });

  it('takes up a run left half way once, then says it broke off', async () => {
    const op = await operator();
    const lost = copy();
    await crash();
    await lost.watch.sweep();
    const expire = () =>
      db.query(
        `UPDATE agent_operator_runs SET "leaseUntil" = now() - interval '1 second' WHERE "operatorId" = $1`,
        [op.id],
      );
    await expire();
    const next = copy();
    await next.queue.drain();
    expect(next.started).toEqual(lost.started);
    await lost.finish();
    expect((await of(op))[0].status).toBe('running');
    await expire();
    await copy().queue.drain();
    expect((await of(op))[0]).toMatchObject({
      status: 'failed',
      reason: 'interrupted',
    });
    await next.finish();
    expect((await of(op))[0].status).toBe('failed');
  });

  it('forgets old runs, not one that waits', async () => {
    const op = await operator();
    const row = (eventKey: string, status: 'done' | 'queued') =>
      runs().create({
        operatorId: op.id,
        ownerUserId: ada,
        applicationId: shop,
        eventKey,
        problemKey: eventKey,
        trigger: { kind: 'person', title: 'x' },
        status,
        createdAt: new Date(Date.now() - 91 * 86_400_000),
      });
    await runs().save([row('a', 'done'), row('b', 'queued')]);
    await copy().watch.forgetOld();
    expect((await of(op)).map((r) => r.eventKey)).toEqual(['b']);
  });
});
