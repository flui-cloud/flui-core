import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { ActionCycleEvents } from '../../action-cycle/commands/action-cycle.events';
import { ActionProposalEntity } from '../../action-cycle/entities/action-proposal.entity';
import { AgentCommandEntity } from '../../action-cycle/entities/agent-command.entity';
import { InboxNote } from '../inbox.core';
import { InboxItemEntity } from '../entities/inbox-item.entity';
import { InboxService } from '../inbox.service';
import { InboxJobsSource } from './inbox-jobs.source';
import { InboxRequestsSource } from './inbox-requests.source';
import { InboxWorkSource } from './inbox-work.source';

jest.mock('../../applications/services/scheduled-jobs.service', () => ({
  ScheduledJobsService: class {},
}));

/** The sweeps are SQL over tables other modules own: only the real schema says whether they hold. */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;

live('where the Inbox gets its news, on Postgres', () => {
  let db: DataSource;
  let inbox: InboxService;
  const ada = randomUUID();
  const bob = randomUUID();
  const app = randomUUID();
  const cluster = randomUUID();

  const itemsOf = (who: string) =>
    db.getRepository(InboxItemEntity).find({
      where: { recipientUserId: who },
      order: { topicKey: 'ASC' },
    });

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      entities: [InboxItemEntity, ActionProposalEntity, AgentCommandEntity],
    }).initialize();
    for (const id of [ada, bob]) {
      await db.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
        id,
        `${id}@example.test`,
      ]);
    }
    await db.query(
      `INSERT INTO infrastructure_clusters (id, name, provider, region, "nodeSize", "k3sTokenEncrypted") VALUES ($1, $2, 'hetzner', 'fsn1', 'cpx22', 'x')`,
      [cluster, `c-${cluster}`],
    );
    await db.query(
      `INSERT INTO applications (id, category, name, slug, "clusterId", "userId", "sourceType", "sourceConfig", "k8sNamespace")
       VALUES ($1, 'user', 'shop', $2, $3, $4, 'docker_image', '{}', 'shop')`,
      [app, `shop-${app}`, cluster, ada],
    );
    inbox = new InboxService(
      db.getRepository(InboxItemEntity),
      { emitInbox: () => undefined } as never,
      { readableBy: async (_: unknown, items: unknown[]) => items } as never,
    );
  });

  beforeEach(() =>
    db.query(`DELETE FROM inbox_items WHERE "recipientUserId" = ANY($1)`, [
      [ada, bob],
    ]),
  );

  afterAll(async () => {
    await db?.query(
      `DELETE FROM infrastructure_operations WHERE "userId" = ANY($1)`,
      [[ada, bob]],
    );
    await db?.query(`DELETE FROM agent_commands WHERE "ownerUserId" = $1`, [
      ada,
    ]);
    await db?.query(`DELETE FROM action_proposals WHERE "ownerUserId" = $1`, [
      ada,
    ]);
    await db?.query(`DELETE FROM applications WHERE id = $1`, [app]);
    await db?.query(`DELETE FROM infrastructure_clusters WHERE id = $1`, [
      cluster,
    ]);
    await db?.query(`DELETE FROM users WHERE id = ANY($1)`, [[ada, bob]]);
    await db?.destroy();
  });

  describe('requests', () => {
    let source: InboxRequestsSource;
    const proposals = () => db.getRepository(ActionProposalEntity);
    const commands = () => db.getRepository(AgentCommandEntity);
    const ask = (over: Partial<ActionProposalEntity> = {}) =>
      proposals().save(
        proposals().create({
          ownerUserId: ada,
          action: 'POST /applications/:id/restart',
          argsDigest: randomUUID(),
          sentence: 'restart shop',
          status: 'PENDING',
          expiresAt: new Date(Date.now() + 600_000),
          target: { type: 'application', id: app, name: 'shop' },
          ...over,
        }),
      );

    beforeEach(() => {
      source = new InboxRequestsSource(
        proposals(),
        commands(),
        new ActionCycleEvents(),
        inbox,
      );
    });

    it('finds what no event told, and follows it to its end', async () => {
      const p = await ask();
      await source.sweep();
      const mine = async () =>
        (await itemsOf(ada)).find((i) => i.topicKey === `request:${p.id}`);
      expect(await mine()).toMatchObject({
        state: 'waiting',
        title: 'Restart shop',
        link: `/agents/requests/${p.id}`,
        applicationId: app,
      });
      await proposals().update({ id: p.id }, { status: 'CONSUMED' });
      const c = await commands().save(
        commands().create({
          proposalId: p.id,
          ownerUserId: ada,
          action: p.action,
          grantId: p.id,
          status: 'UNCERTAIN',
          consentExpiresAt: new Date(),
        }),
      );
      await source.sweep();
      expect((await mine())?.state).toBe('attention');
      await commands().update({ id: c.id }, { status: 'SUCCEEDED' });
      await source.sweep();
      expect((await mine())?.state).toBe('done');
      expect(await source.sweep()).toBe(0);
    });

    it('puts a denied request to rest without asking to be read', async () => {
      const p = await ask({ status: 'DENIED' });
      await source.refresh(p.id);
      const [item] = (await itemsOf(ada)).filter(
        (i) => i.topicKey === `request:${p.id}`,
      );
      expect(item).toMatchObject({ state: 'closed' });
      expect(item.readAt).not.toBeNull();
    });
  });

  describe('operations and diagnoses', () => {
    const run = async (over: Record<string, unknown> = {}) => {
      const o = {
        id: randomUUID(),
        type: 'deploy_application',
        status: 'FAILED',
        user: bob,
        command: null,
        error: 'image not found: https://u:hunter2@reg.example/x',
        actor: null,
        began: 120,
        ended: 0,
        policy: undefined as string | undefined,
        on: app as string | null,
        ...over,
      };
      await db.query(
        `INSERT INTO infrastructure_operations
           (id, "operationType", status, "userId", "commandId", "errorMessage", metadata,
            "resourceType", "resourceId", "createdAt", "completedAt", "actorKind")
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'application', $8,
                 now() - $9::int * interval '1 second', now() - $10::int * interval '1 second', $11)`,
        [
          o.id,
          o.type,
          o.status,
          o.user,
          o.command,
          o.error,
          JSON.stringify({
            applicationId: o.on ?? undefined,
            clusterId: cluster,
            policyId: o.policy,
          }),
          o.on,
          o.began,
          o.ended,
          o.actor,
        ],
      );
      return o.id;
    };
    const sweep = () => new InboxWorkSource(db as never, inbox).sweep();

    beforeEach(() =>
      db.query(
        `DELETE FROM infrastructure_operations WHERE "userId" = ANY($1)`,
        [[ada, bob]],
      ),
    );

    it('tells a failure to whoever started it and to the owner, without the secret', async () => {
      const id = await run();
      await sweep();
      await sweep();
      for (const who of [ada, bob]) {
        expect(await itemsOf(who)).toEqual([
          expect.objectContaining({
            topicKey: `operation:${id}`,
            state: 'failed',
            title: 'shop: deploy failed',
            link: `/apps/applications/${app}`,
            readAt: null,
          }),
        ]);
      }
      expect((await itemsOf(bob))[0].body).not.toContain('hunter2');
    });

    it('tells a success only to whoever started it, and nothing a request already tells', async () => {
      await run({ status: 'COMPLETED', error: null });
      await run({ command: randomUUID() });
      await sweep();
      expect(await itemsOf(ada)).toEqual([]);
      expect((await itemsOf(bob)).map((i) => i.title)).toEqual([
        'shop: deploy finished',
      ]);
    });

    it('rings for what a person set off or Flui did alone, never for what a key ran', async () => {
      const worth = async (id: string, who = bob) =>
        (await itemsOf(who)).find((i) => i.topicKey === `operation:${id}`);
      const byPerson = await run({ actor: 'user' });
      const atOnce = await run({ actor: 'user', began: 20 });
      const byKey = await run({ actor: 'key', began: 300 });
      await sweep();
      expect(await worth(byPerson)).toMatchObject({ rings: 'problem' });
      expect(await worth(atOnce)).toMatchObject({ rings: 'minor' });
      expect(await worth(byKey)).toMatchObject({ rings: 'none' });
      expect(await worth(byKey, ada)).toMatchObject({ rings: 'problem' });
    });

    it('takes a step for part of the work that was going on when it began', async () => {
      const root = await run({ actor: 'key', type: 'run_restore_job' });
      const step = await run({ began: 100, ended: 5 });
      const alone = await run({
        user: ada,
        type: 'run_backup_job',
        began: 100,
      });
      await sweep();
      const all = [...(await itemsOf(bob)), ...(await itemsOf(ada))];
      const of = (id: string) =>
        all.find((i) => i.topicKey === `operation:${id}`);
      expect(of(step)).toMatchObject({
        rings: 'none',
        foldKey: `work:${root}`,
      });
      expect(of(alone)).toMatchObject({
        rings: 'problem',
        foldKey: `work:${alone}`,
      });
    });

    it('rings the first time something fails by itself, not every night', async () => {
      const backup = { user: ada, type: 'run_backup_job' };
      await run({ ...backup, status: 'COMPLETED', began: 900, ended: 890 });
      const first = await run({ ...backup, began: 600, ended: 590 });
      await sweep();
      const second = await run({ ...backup, began: 300, ended: 290 });
      await sweep();
      const third = await run({ ...backup, began: 200, ended: 190 });
      await sweep();
      await run({ ...backup, status: 'COMPLETED', began: 150, ended: 140 });
      const again = await run({ ...backup, began: 100, ended: 90 });
      await sweep();
      const items = await itemsOf(ada);
      const of = (id: string) =>
        items.find((i) => i.topicKey === `operation:${id}`);
      expect(of(first)?.rings).toBe('problem');
      expect(of(second)?.rings).toBe('minor');
      expect(of(third)?.rings).toBe('minor');
      expect(of(again)?.rings).toBe('problem');
    });

    it('never takes the backups of one plan for those of another', async () => {
      const backup = { user: ada, type: 'run_backup_job', on: null };
      const one = await run({ ...backup, policy: 'one', began: 600 });
      await sweep();
      const other = await run({ ...backup, policy: 'other', began: 300 });
      const same = await run({ ...backup, policy: 'one', began: 200 });
      await sweep();
      const items = await itemsOf(ada);
      const of = (id: string) =>
        items.find((i) => i.topicKey === `operation:${id}`)?.rings;
      expect([of(one), of(other), of(same)]).toEqual([
        'problem',
        'problem',
        'minor',
      ]);
    });

    it('rings for a failure when the one before was not told', async () => {
      await run({ user: ada, actor: 'key', began: 600, ended: 590 });
      await sweep();
      const next = await run({ user: ada, began: 300 });
      await sweep();
      expect(
        (await itemsOf(ada)).find((i) => i.topicKey === `operation:${next}`)
          ?.rings,
      ).toBe('problem');
    });

    it('never takes what Flui starts by the clock for part of what a key is doing', async () => {
      await run({ user: ada, actor: 'key', status: 'COMPLETED', began: 300 });
      const nightly = await run({
        user: ada,
        type: 'run_backup_job',
        began: 100,
        policy: 'one',
      });
      await sweep();
      expect(
        (await itemsOf(ada)).find((i) => i.topicKey === `operation:${nightly}`),
      ).toMatchObject({ rings: 'problem', foldKey: `work:${nightly}` });
    });

    it('keeps one item for a crash that repeats, until it is over', async () => {
      const crash = (ago: string) =>
        db.query(
          `INSERT INTO crash_diagnoses (id, "applicationId", "podName", category, severity, title, explanation, "suggestedAction", "createdAt")
           VALUES ($1, $2, 'p', (enum_range(NULL::crash_diagnoses_category_enum))[1], 'critical', 'It keeps restarting', 'why', '{}', now() - $3::interval)`,
          [randomUUID(), app, ago],
        );
      await crash('10 minutes');
      await sweep();
      await inbox.markRead(ada);
      await crash('1 minute');
      await sweep();
      const [item, ...others] = await itemsOf(ada);
      expect(others).toEqual([]);
      expect(item).toMatchObject({ state: 'attention' });
      expect(item.readAt).not.toBeNull();
      await db.query(
        `UPDATE crash_diagnoses SET "resolvedAt" = now() WHERE "applicationId" = $1`,
        [app],
      );
      await sweep();
      expect((await itemsOf(ada))[0]).toMatchObject({
        state: 'done',
        title: 'shop: It keeps restarting (over)',
      });
      await db.query(`DELETE FROM crash_diagnoses WHERE "applicationId" = $1`, [
        app,
      ]);
    });
  });

  it('tells a failing schedule once, counts the rest, and says when it works again', async () => {
    await db.query(
      `INSERT INTO scheduled_jobs ("applicationId", name, "resourceName", schedule, command)
       VALUES ($1, 'nightly', 'shop-nightly', '0 3 * * *', 'true')`,
      [app],
    );
    const at = (h: number) => new Date(Date.UTC(2026, 11, 20 + h));
    const runs: Array<Record<string, unknown>> = [];
    const reasons = jest.fn().mockResolvedValue('Out of memory.');
    const source = new InboxJobsSource(
      db.getRepository('scheduled_jobs' as never) as never,
      db.getRepository(InboxItemEntity),
      {
        endedRuns: async (id: string) => (id === app ? [...runs] : []),
        getRunFailure: reasons,
      } as never,
      inbox,
    );
    const ran = (day: number, succeeded: boolean) =>
      runs.unshift({
        schedule: 'nightly',
        jobName: `n-${day}`,
        succeeded,
        startedAt: at(day),
      });
    const mine = async () => (await itemsOf(ada))[0];

    ran(0, true);
    await source.sweep();
    expect(await mine()).toBeUndefined();

    ran(1, false);
    await source.sweep();
    await source.sweep();
    expect(reasons).toHaveBeenCalledTimes(1);
    expect(await mine()).toMatchObject({
      title: 'shop: "nightly" failed',
      body: 'The run failed. Out of memory.',
      readAt: null,
    });

    await inbox.markRead(ada);
    ran(2, false);
    await source.sweep();
    const again = await mine();
    expect(again.body).toContain('The last 2 runs failed.');
    expect(again.readAt).not.toBeNull();

    ran(3, true);
    await source.sweep();
    expect(await mine()).toMatchObject({
      state: 'done',
      title: 'shop: "nightly" runs again',
      readAt: null,
    } as Partial<InboxNote>);
  });
});
