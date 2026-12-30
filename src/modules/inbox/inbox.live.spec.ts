import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { ActionProposalEntity } from '../action-cycle/entities/action-proposal.entity';
import { InboxItemEntity } from './entities/inbox-item.entity';
import { InboxNote, InboxState, requestTopic } from './inbox.core';
import { InboxService } from './inbox.service';

/** Order, repeats and whose item it is are decided by the database. */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;

live('the Inbox on Postgres', () => {
  let db: DataSource;
  let inbox: InboxService;
  let hidden: Set<string>;
  const pushed: Array<[string, string | null]> = [];
  const news: string[] = [];
  const ada = randomUUID();
  const bob = randomUUID();
  const as = (userId: string) => ({ userId }) as AuthenticatedUser;
  const T0 = new Date('2026-12-27T10:00:00Z');
  const T1 = new Date('2026-12-27T11:00:00Z');

  const note = (state: InboxState, over: Partial<InboxNote> = {}) =>
    ({
      recipientUserId: ada,
      topicKey: 'request:1',
      kind: 'request',
      state,
      round: T0,
      tone: 'info',
      title: `it is ${state}`,
      ...over,
    }) as InboxNote;
  const titles = async (userId = ada, view: 'inbox' | 'waiting' = 'inbox') =>
    (await inbox.list(as(userId), view)).items.map((i) => i.title);
  const only = async (userId = ada) =>
    (await inbox.list(as(userId), 'inbox')).items[0];

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      entities: [InboxItemEntity, ActionProposalEntity],
    }).initialize();
    for (const id of [ada, bob]) {
      await db.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
        id,
        `${id}@example.test`,
      ]);
    }
    inbox = new InboxService(
      db.getRepository(InboxItemEntity),
      {
        emitInbox: (user: string, id: string | null) => pushed.push([user, id]),
      } as never,
      {
        readableBy: async (_: unknown, items: InboxItemEntity[]) =>
          items.filter((i) => !hidden.has(i.applicationId ?? '')),
      } as never,
    );
    inbox.onNews(({ id }) => news.push(id));
  });

  beforeEach(async () => {
    await db.query(
      `DELETE FROM inbox_items WHERE "recipientUserId" = ANY($1)`,
      [[ada, bob]],
    );
    hidden = new Set();
    pushed.length = 0;
    news.length = 0;
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM users WHERE id = ANY($1)`, [[ada, bob]]);
    await db?.destroy();
  });

  it('ends in the same place whatever order events arrive in, and however often', async () => {
    const states: InboxState[] = ['waiting', 'running', 'done'];
    for (const order of [
      [0, 1, 2],
      [2, 1, 0],
      [1, 2, 0, 1, 2, 0],
      [2, 2, 0],
    ]) {
      await db.query(`DELETE FROM inbox_items WHERE "recipientUserId" = $1`, [
        ada,
      ]);
      for (const i of order) await inbox.put(note(states[i]));
      expect(await titles()).toEqual(['it is done']);
    }
    await Promise.all(
      [...states, ...states, ...states].map((s) => inbox.put(note(s))),
    );
    expect(await titles()).toEqual(['it is done']);
  });

  it('starts again when the same thing is really asked again', async () => {
    await inbox.put(note('done'));
    await inbox.put(note('waiting', { round: T1 }));
    expect((await only()).state).toBe('waiting');
    await inbox.put(note('done'));
    expect((await only()).state).toBe('waiting');
  });

  it('asks to be read again on news, and not when the person already knows', async () => {
    await inbox.put(note('waiting'));
    await inbox.markRead(ada, [(await only()).id]);
    await inbox.put(note('running', { quiet: true }));
    expect(await only()).toMatchObject({ state: 'running', read: true });
    await inbox.put(note('failed'));
    expect(await only()).toMatchObject({ state: 'failed', read: false });
    await new Promise((resolve) => setImmediate(resolve));
    expect(news).toHaveLength(2);
  });

  it('tells a failure that repeats once, and its end', async () => {
    const job = { topicKey: 'schedule:1', quietIfSame: true };
    const at = (h: number) => new Date(T0.getTime() + h * 3_600_000);
    await inbox.put(note('failed', { ...job, round: at(0) }));
    await inbox.archive(ada, [(await only()).id]);
    await inbox.put(note('failed', { ...job, round: at(1), title: 'twice' }));
    expect(await titles()).toEqual([]);
    expect((await inbox.list(as(ada), 'archived')).items[0].title).toBe(
      'twice',
    );
    await inbox.put(note('done', { ...job, round: at(2), title: 'over' }));
    expect(await titles()).toEqual(['over']);
  });

  it('says in full what is asked where the title is only the start of it, to its owner alone', async () => {
    const requests = db.getRepository(ActionProposalEntity);
    const ask = async (sentence: string) => {
      const { id } = await requests.save({
        ownerUserId: ada,
        action: 'POST /applications/:id/deploy',
        routePath: '/applications/a/deploy',
        argsDigest: randomUUID(),
        sentence,
        status: 'PENDING',
      });
      return { id, topicKey: requestTopic(id) };
    };
    const long = `copy ${'every table of the shop, '.repeat(20)}and nothing else`;
    const whole = await ask(long);
    const short = await ask('restart shop');
    await inbox.put(note('waiting', { ...whole, title: long }));
    await inbox.put(
      note('waiting', { ...whole, title: long, recipientUserId: bob }),
    );
    const mine = await only();
    expect(mine.title.length).toBeLessThanOrEqual(200);
    expect(mine.sentence).toBe(long);
    expect((await inbox.one(as(ada), mine.id))?.sentence).toBe(long);
    expect((await only(bob)).sentence).toBeUndefined();
    await inbox.put(note('waiting', { ...short, title: 'Restart shop' }));
    expect(
      (await inbox.list(as(ada), 'inbox')).items.map((i) => i.sentence),
    ).toEqual(expect.arrayContaining([long, undefined]));
    await requests.delete({ ownerUserId: ada });
  });

  it('carries what to know before answering a request, and nothing of it to anybody else', async () => {
    const requests = db.getRepository(ActionProposalEntity);
    const told = {
      clause: 'in project "Lab",\n on cluster "paris"',
      risks: [
        {
          code: 'data_copied',
          message: 'It is copied.',
          level: 'risk' as const,
        },
      ],
      destination: { project: 'Lab', cluster: 'paris', sameAsOriginal: false },
    };
    const action = 'POST /projects/:projectId/stacks/:stackId/clone';
    const ask = async (requester: object | null) => {
      const { id } = await requests.save({
        ownerUserId: ada,
        action,
        argsDigest: randomUUID(),
        sentence: 'copy it',
        status: 'PENDING',
        requester: requester as never,
      });
      return { topicKey: requestTopic(id), title: 'Copy it' };
    };
    const asked = await ask({ userId: ada, kind: 'agent', roles: {}, told });
    await inbox.put(note('waiting', asked));
    await inbox.put(note('waiting', { ...asked, recipientUserId: bob }));
    const mine = await only();
    expect(mine).toMatchObject({
      ...told,
      clause: 'in project "Lab", on cluster "paris"',
      action,
    });
    expect(mine.sentence).toBeUndefined();
    expect(await inbox.one(as(ada), mine.id)).toEqual(mine);
    const other = await only(bob);
    expect([other.action, other.risks, other.destination]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    await db.query(`DELETE FROM inbox_items WHERE "recipientUserId" = $1`, [
      ada,
    ]);
    await inbox.put(note('waiting', await ask(null)));
    expect(await only()).toMatchObject({ action });
    expect((await only()).risks).toBeUndefined();
    await requests.delete({ ownerUserId: ada });
  });

  it('does not begin an item that may only be changed', async () => {
    expect(await inbox.put(note('done', { onlyIfThere: true }))).toBeNull();
    expect(await titles()).toEqual([]);
  });

  it('knows who was told, to close it for them without a sound', async () => {
    const needs = ['cluster:manage'];
    await inbox.put(note('attention', { needs }));
    expect(await inbox.holdersOf('request:1')).toEqual([
      expect.objectContaining({ recipientUserId: ada, needs }),
    ]);
    expect(await inbox.holdersOf('request:2')).toEqual([]);
  });

  it('keeps an archived question among what waits, and refuses to delete it', async () => {
    await inbox.put(note('waiting', { openUntil: new Date(Date.now() + 6e4) }));
    const { id } = await only();
    expect(await inbox.archive(ada, [id])).toBe(1);
    expect(await titles()).toEqual([]);
    expect(await titles(ada, 'waiting')).toHaveLength(1);
    expect(await inbox.counts(as(ada))).toEqual({ unread: 0, waiting: 1 });
    await expect(inbox.remove(ada, id)).rejects.toThrow(
      'waits for your answer',
    );
    await inbox.unarchive(ada, [id]);
    expect(await titles()).toHaveLength(1);
  });

  it('belongs to one person: another can neither see nor change it', async () => {
    await inbox.put(note('done'));
    await inbox.put(note('done', { recipientUserId: bob }));
    const mine = await only();
    expect(await inbox.markRead(bob, [mine.id])).toBe(0);
    expect(await inbox.archive(bob, [mine.id])).toBe(0);
    await inbox.remove(bob, mine.id);
    expect(await only()).toMatchObject({ read: false });
    pushed.length = 0;
    await inbox.markRead(ada);
    expect(pushed).toEqual([[ada, null]]);
    expect((await only(bob)).read).toBe(false);
  });

  it('stops showing what the person may no longer read', async () => {
    const app = randomUUID();
    await inbox.put(note('done', { applicationId: app }));
    expect(await titles()).toHaveLength(1);
    hidden.add(app);
    expect(await titles()).toEqual([]);
    expect(await inbox.counts(as(ada))).toEqual({ unread: 0, waiting: 0 });
  });

  it('does not write again what was deleted, and says nothing for a stranger', async () => {
    await inbox.put(note('done'));
    await inbox.remove(ada, (await only()).id);
    await inbox.put(note('done'));
    expect(await titles()).toEqual([]);
    expect(
      await inbox.put(note('done', { recipientUserId: randomUUID() })),
    ).toBeNull();
  });

  it('says when a thing happened, not when it was heard of, and never later than now', async () => {
    await inbox.put(note('done', { at: T1 }));
    expect((await only()).changedAt).toEqual(T1);
    expect(news).toHaveLength(1);
    const ahead = new Date(Date.now() + 86_400_000);
    await inbox.put(note('done', { topicKey: 'request:2', at: ahead }));
    const items = (await inbox.list(as(ada), 'inbox')).items;
    expect(items[0].changedAt.getTime()).toBeLessThan(ahead.getTime());
  });

  it('tells the same state once when asked to, and a different one again', async () => {
    const run = (state: InboxState, round: Date) =>
      inbox.put(note(state, { round, at: round, quietIfSame: true }));
    await run('failed', T0);
    await run('failed', T1);
    expect(news).toHaveLength(1);
    expect((await only()).changedAt).toEqual(T0);
    await run('done', new Date(T1.getTime() + 1000));
    expect(news).toHaveLength(2);
  });

  it('keeps ninety days and five hundred items, never touching the last days', async () => {
    const now = new Date();
    const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
    await db.query(
      `INSERT INTO inbox_items ("recipientUserId","topicKey",kind,state,stage,round,tone,title,"changedAt")
       SELECT $1, 'x:' || n, 'notice', 'info', 3, now(), 'info', 'n',
              CASE WHEN n <= 10 THEN $2::timestamptz WHEN n <= 520 THEN $3::timestamptz ELSE now() END
         FROM generate_series(1, 560) n`,
      [ada, ago(91), ago(10)],
    );
    await inbox.put(note('done', { recipientUserId: bob }));
    expect(await inbox.forgetOld(now)).toBe(60);
    const left = await db.query(
      `SELECT "recipientUserId" AS who, count(*)::int AS n FROM inbox_items
        WHERE "recipientUserId" = ANY($1) GROUP BY 1`,
      [[ada, bob]],
    );
    expect(left).toEqual(
      expect.arrayContaining([
        { who: ada, n: 500 },
        { who: bob, n: 1 },
      ]),
    );
  });
});
