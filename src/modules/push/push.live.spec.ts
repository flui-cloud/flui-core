import { createECDH, randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { WebSessionEntity } from '../auth/web-session/web-session.entity';
import { WebSessionEvents } from '../auth/web-session/web-session.events';
import { InboxItemEntity } from '../inbox/entities/inbox-item.entity';
import { NotificationChoiceEntity } from './notification-choice.entity';
import { NotificationChoicesService } from './notification-choices.service';
import { NotificationTopicEntity } from './notification-topic.entity';
import { NotificationTopicsService } from './notification-topics.service';
import { PushDeviceEntity } from './push-device.entity';
import { PlannedPush } from './push-message';
import { PushOutcome } from './push-sender';
import { PushService } from './push.service';
import { PushTarget } from './web-push.core';

/** Who is told is decided by the database at the moment of sending. */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;

live('notifications on Postgres', () => {
  let db: DataSource;
  let push: PushService;
  let choices: NotificationChoicesService;
  let topics: NotificationTopicsService;
  let solved = 'email';
  let guest = false;
  let hear: (news: { id: string }) => unknown;
  const events = new WebSessionEvents();
  const sent: Array<{ to: string; message: PlannedPush['message'] }> = [];
  let answers: PushOutcome[] = [];
  const ada = randomUUID();
  const bob = randomUUID();
  const cluster = randomUUID();
  const project = randomUUID();
  const shop = randomUUID();
  const lab = randomUUID();
  const parts = [randomUUID(), randomUUID()];
  const [web, store] = parts;
  const phone = 'https://web.push.apple.com/phone';
  const laptop = 'https://fcm.googleapis.com/fcm/send/laptop';

  const target = (endpoint: string): PushTarget => {
    const browser = createECDH('prime256v1');
    browser.generateKeys();
    return {
      endpoint,
      p256dh: browser.getPublicKey().toString('base64url'),
      auth: Buffer.alloc(16, 1).toString('base64url'),
    };
  };
  const signIn = async (userId: string, over: object = {}) => {
    const now = new Date();
    const row = await db.getRepository(WebSessionEntity).save({
      secretHash: randomUUID(),
      userId,
      renewedAt: now,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + 3600_000),
      device: 'Safari on iPhone',
      ...over,
    });
    return row.id;
  };
  const item = async (
    recipientUserId: string,
    state = 'waiting',
    over: object = {},
  ) => {
    const row = await db.getRepository(InboxItemEntity).save({
      recipientUserId,
      topicKey: `request:${randomUUID()}`,
      kind: 'request',
      state,
      stage: 0,
      round: new Date(),
      tone: state === 'failed' ? 'error' : 'info',
      title: 'Restart checkout-api',
      changedAt: new Date(),
      ...over,
    } as never);
    return (row as unknown as InboxItemEntity).id;
  };
  const told = async (userId: string, state?: string, over?: object) => {
    sent.length = 0;
    await push.tell(await item(userId, state, over));
    return sent.map((s) => s.to);
  };

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      entities: [
        InboxItemEntity,
        WebSessionEntity,
        PushDeviceEntity,
        NotificationChoiceEntity,
        NotificationTopicEntity,
      ],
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
      `INSERT INTO projects (id, name, slug) VALUES ($1, $2, $2)`,
      [project, `p-${project}`],
    );
    for (const id of [shop, lab]) {
      await db.query(
        `INSERT INTO applications (id, category, name, slug, "clusterId", "userId", "projectId", "sourceType", "sourceConfig", "k8sNamespace")
         VALUES ($1, 'user', $2, $2, $3, $4, $5, 'docker_image', '{}', 'x')`,
        [id, `a-${id}`, cluster, ada, project],
      );
    }
    choices = new NotificationChoicesService(
      db.getRepository(NotificationChoiceEntity),
      {
        findByIdsLite: async (ids: string[]) => ids.map((id) => ({ id })),
      } as never,
      {
        filterReadable: async (_: unknown, apps: unknown[]) => apps,
        isSandboxGuest: async () => guest,
      } as never,
    );
    const emails = {
      solvedFor: async () => solved,
      topicsFor: async () => ['applications', 'sign-in-attempts'],
      of: async () => ({
        available: true,
        warnings: false,
        topics: [
          { topic: 'applications', how: 'daily', onlyWarnings: false },
          { topic: 'sign-in-attempts', how: 'now', onlyWarnings: true },
        ],
      }),
    } as never;
    topics = new NotificationTopicsService(
      db.getRepository(NotificationTopicEntity),
      db.getRepository(PushDeviceEntity),
      emails,
    );
    push = new PushService(
      db.getRepository(PushDeviceEntity),
      db.getRepository(InboxItemEntity),
      { onNews: (listener: typeof hear) => (hear = listener) } as never,
      choices,
      topics,
      emails,
      events,
      {
        encrypt: (text: string) => Buffer.from(text).toString('base64'),
        decrypt: (text: string) => Buffer.from(text, 'base64').toString(),
      } as never,
      {
        publicKey: 'key',
        send: async (to: PushTarget, planned: PlannedPush) => {
          sent.push({ to: to.endpoint, message: planned.message });
          return answers.shift() ?? 'sent';
        },
      } as never,
    );
    push.onModuleInit();
  });

  beforeEach(async () => {
    answers = [];
    solved = 'email';
    guest = false;
    await db.query(`DELETE FROM notification_topics WHERE "userId" = ANY($1)`, [
      [ada, bob],
    ]);
    await db.query(
      `DELETE FROM inbox_items WHERE "recipientUserId" = ANY($1)`,
      [[ada, bob]],
    );
    await db.query(
      `DELETE FROM notification_choices WHERE "userId" = ANY($1)`,
      [[ada, bob]],
    );
    await db.query(`DELETE FROM web_sessions WHERE "userId" = ANY($1)`, [
      [ada, bob],
    ]);
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM applications WHERE id = ANY($1)`, [
      [shop, lab, ...parts],
    ]);
    await db?.query(`DELETE FROM catalog_installs WHERE "clusterId" = $1`, [
      cluster,
    ]);
    await db?.query(
      `DELETE FROM catalog_app_definitions WHERE slug LIKE 'photos-%'`,
    );
    await db?.query(`DELETE FROM projects WHERE id = $1`, [project]);
    await db?.query(`DELETE FROM infrastructure_clusters WHERE id = $1`, [
      cluster,
    ]);
    await db?.query(`DELETE FROM users WHERE id = ANY($1)`, [[ada, bob]]);
    await db?.destroy();
  });

  it('tells every browser of the person, and nobody else', async () => {
    for (const endpoint of [phone, laptop]) {
      const sessionId = await signIn(ada);
      await push.turnOn({ userId: ada, sessionId }, target(endpoint), {
        everything: false,
      });
    }
    expect((await told(ada)).sort()).toEqual([laptop, phone]);
    expect(await told(bob)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('is woken by the Inbox', async () => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), {
      everything: false,
    });
    sent.length = 0;
    const id = await item(ada);
    await hear({ id });
    expect(sent.map((s) => s.message)).toEqual([
      { v: 1, about: 'request', id, title: 'Restart checkout-api' },
    ]);
  });

  it('tells of finished work only a browser that asked for it', async () => {
    const who = { userId: ada, sessionId: await signIn(ada) };
    await push.turnOn(who, target(phone), { everything: false });
    expect(await told(ada, 'done')).toEqual([]);
    expect(await told(ada, 'failed')).toEqual([phone]);
    await push.turnOn(who, target(phone), { everything: true });
    expect(await told(ada, 'done')).toEqual([phone]);
  });

  it.each([
    ['signed out', { endedAt: new Date() }],
    ['past its end', { expiresAt: new Date(Date.now() - 1000) }],
    ['unused for too long', { lastSeenAt: new Date(Date.now() - 8 * 864e5) }],
  ])('says nothing to a browser %s', async (_how, over) => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), {
      everything: true,
    });
    expect(await told(ada)).toEqual([phone]);
    await db.getRepository(WebSessionEntity).update({ id: sessionId }, over);
    expect(await told(ada)).toEqual([]);
  });

  it('forgets the browser when its sign-in ends, and when the row goes', async () => {
    const first = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId: first }, target(phone), {
      everything: true,
    });
    events.ended(first);
    await new Promise((wait) => setTimeout(wait, 100));
    expect(await push.of(ada, first)).toBeNull();
    const second = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId: second }, target(phone), {
      everything: true,
    });
    await db.getRepository(WebSessionEntity).delete({ id: second });
    expect(await push.of(ada, second)).toBeNull();
  });

  it('gives a browser to whoever is signed in on it now', async () => {
    const adas = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId: adas }, target(phone), {
      everything: true,
    });
    const bobs = await signIn(bob);
    await push.turnOn({ userId: bob, sessionId: bobs }, target(phone), {
      everything: true,
    });
    expect(await told(ada)).toEqual([]);
    expect(await told(bob)).toEqual([phone]);
  });

  it('keeps one row when two pages register at once', async () => {
    const who = { userId: ada, sessionId: await signIn(ada) };
    const same = target(phone);
    await Promise.all(
      [1, 2, 3].map(() => push.turnOn(who, same, { everything: true })),
    );
    expect(await told(ada)).toEqual([phone]);
  });

  it('turns off only a browser of the caller', async () => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), {
      everything: true,
    });
    expect(await push.turnOff(bob, sessionId)).toBe(false);
    expect(await push.turnOff(ada, sessionId)).toBe(true);
    expect(await told(ada)).toEqual([]);
  });

  it('stops writing to an address that is gone, until the page brings a new one', async () => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), {
      everything: true,
    });
    answers = ['gone'];
    await told(ada);
    expect(await push.of(ada, sessionId)).not.toBeNull();
    expect(await told(ada)).toEqual([]);
    await push.turnOn({ userId: ada, sessionId }, target(laptop), {
      everything: true,
    });
    expect(await told(ada)).toEqual([laptop]);
  });

  it('says nothing to somebody who was blocked', async () => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), {
      everything: true,
    });
    await db.query(`UPDATE users SET "blockedAt" = now() WHERE id = $1`, [ada]);
    expect(await told(ada)).toEqual([]);
    await db.query(`UPDATE users SET "blockedAt" = NULL WHERE id = $1`, [ada]);
    expect(await told(ada)).toEqual([phone]);
  });

  it('stops at thirty an hour, and keeps room for what waits for an answer', async () => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), {
      everything: true,
    });
    let heard = 0;
    for (let i = 0; i < 33; i++) heard += (await told(ada, 'done')).length;
    expect(heard).toBe(30);
    expect(await told(ada)).toEqual([phone]);
    await db
      .getRepository(PushDeviceEntity)
      .update({ sessionId }, { windowStart: new Date(Date.now() - 3601_000) });
    expect(await told(ada, 'done')).toEqual([phone]);
  });

  describe('what a person chose', () => {
    const user = { userId: ada } as never;
    beforeEach(async () => {
      const sessionId = await signIn(ada);
      await push.turnOn({ userId: ada, sessionId }, target(phone), {
        everything: false,
      });
    });
    const failed = (applicationId: string) =>
      told(ada, 'failed', { applicationId });

    it('hears nothing of a project that was silenced, not even a question', async () => {
      await choices.choose(user, 'project', project, 'nothing');
      expect(await failed(shop)).toEqual([]);
      expect(await told(ada, 'waiting', { applicationId: shop })).toEqual([]);
      expect(await told(ada, 'waiting', { projectId: project })).toEqual([]);
      expect(await told(ada, 'failed')).toEqual([phone]);
    });

    it('lets an application differ from its project', async () => {
      await choices.choose(user, 'project', project, 'nothing');
      await choices.choose(user, 'application', shop, 'all');
      expect(await failed(lab)).toEqual([]);
      expect(await told(ada, 'done', { applicationId: shop })).toEqual([phone]);
      expect(await failed(shop)).toEqual([phone]);
    });

    it('goes back to what the device does, and lists what is chosen by name', async () => {
      await choices.choose(user, 'application', shop, 'all');
      await choices.choose(user, 'application', shop, 'nothing');
      expect(await choices.list(ada)).toEqual([
        { about: 'application', id: shop, name: `a-${shop}`, level: 'nothing' },
      ]);
      expect(await choices.list(bob)).toEqual([]);
      expect(await choices.about(user, 'application', shop)).toEqual([
        { about: 'application', id: shop, name: `a-${shop}`, level: 'nothing' },
        {
          about: 'project',
          id: project,
          name: `p-${project}`,
          level: undefined,
        },
      ]);
      expect(await choices.about(user, 'project', project)).toHaveLength(1);
      await choices.forget(bob, 'application', shop);
      expect(await failed(shop)).toEqual([]);
      await choices.forget(ada, 'application', shop);
      expect(await choices.list(ada)).toEqual([]);
      expect(await failed(shop)).toEqual([phone]);
    });

    it('never lets a lesser notice hide a graver one', async () => {
      const about = (tone: string) =>
        told(ada, 'attention', { applicationId: shop, tone, rings: 'problem' });
      expect(await about('info')).toEqual([phone]);
      expect(await about('info')).toEqual([]);
      expect(await about('warning')).toEqual([phone]);
      expect(await about('info')).toEqual([]);
      expect(await about('error')).toEqual([phone]);
      expect(await about('error')).toEqual([]);
    });

    it('treats an app installed in several parts as one', async () => {
      const install = randomUUID();
      await db.query(
        `INSERT INTO catalog_app_definitions (id, slug, version, name, category, "appType", "rawYaml", manifest, checksum)
         VALUES ($1, $2, '1', 'Photos', 'media', (enum_range(NULL::catalog_app_definitions_apptype_enum))[1], '', '{}', 'x')`,
        [install, `photos-${install}`],
      );
      await db.query(
        `INSERT INTO catalog_installs (id, "catalogAppDefinitionId", "clusterId", "displayName", slug)
         VALUES ($1, $1, $2, 'Photos', $3)`,
        [install, cluster, `photos-${install}`],
      );
      for (const id of parts) {
        await db.query(
          `INSERT INTO applications (id, category, name, slug, "clusterId", "userId", "projectId", "sourceType", "sourceConfig", "k8sNamespace", metadata)
           VALUES ($1, 'user', $2, $2, $3, $4, $5, 'docker_image', '{}', 'x', $6)`,
          [
            id,
            `a-${id}`,
            cluster,
            ada,
            project,
            JSON.stringify({ catalogInstallId: install }),
          ],
        );
      }
      expect(await failed(web)).toEqual([phone]);
      expect(await failed(store)).toEqual([]);
      await choices.choose(user, 'application', store, 'all');
      await choices.choose(user, 'application', web, 'nothing');
      expect(await told(ada, 'done', { applicationId: store })).toEqual([]);
      expect((await choices.about(user, 'application', store))[0]).toEqual({
        about: 'application',
        id: store,
        name: 'Photos',
        level: 'nothing',
      });
      expect(await choices.list(ada)).toEqual([
        { about: 'application', id: web, name: 'Photos', level: 'nothing' },
      ]);
      await choices.forget(ada, 'application', store);
      expect(await choices.list(ada)).toEqual([]);
      expect(await told(ada, 'done', { applicationId: shop })).toEqual([]);
    });

    it('rings once for one fault, wherever it shows', async () => {
      expect(await told(ada, 'failed', { foldKey: 'work:1' })).toEqual([phone]);
      expect(
        await told(ada, 'failed', { foldKey: 'work:1', applicationId: shop }),
      ).toEqual([]);
      expect(await failed(shop)).toEqual([phone]);
      expect(await failed(shop)).toEqual([]);
      const nodeDown = { clusterId: cluster, foldKey: `alert:down:${cluster}` };
      expect(await told(ada, 'failed', nodeDown)).toEqual([phone]);
      expect(await told(ada, 'failed', nodeDown)).toEqual([]);
      expect(await told(ada, 'waiting', { applicationId: shop })).toEqual([
        phone,
      ]);
      await db.query(
        `UPDATE inbox_items SET "rangAt" = now() - interval '31 minutes' WHERE "recipientUserId" = $1`,
        [ada],
      );
      expect(await failed(shop)).toEqual([phone]);
    });

    it('says once that many things went wrong, then waits', async () => {
      const abouts: Array<string | undefined> = [];
      for (let i = 0; i < 6; i++) {
        await told(ada, 'failed');
        abouts.push(sent[0]?.message.about);
      }
      expect(abouts).toEqual([
        'attention',
        'attention',
        'attention',
        'many',
        undefined,
        undefined,
      ]);
    });

    it('rings once when several places tell of it at the same moment', async () => {
      const ids = await Promise.all(
        [1, 2, 3].map(() => item(ada, 'failed', { applicationId: shop })),
      );
      sent.length = 0;
      await Promise.all(ids.map((id) => push.tell(id)));
      expect(sent).toHaveLength(1);
    });

    it('leaves the name out for who hides it, and keeps that when asked again', async () => {
      const who = { userId: ada, sessionId: await signIn(ada) };
      const again = target(phone);
      await push.turnOn(who, again, { everything: false, names: false });
      await push.turnOn(who, again, { everything: false });
      await failed(shop);
      expect(sent.map((s) => Object.keys(s.message).sort())).toEqual([
        ['about', 'id', 'v'],
      ]);
    });
  });

  describe('which kinds of news', () => {
    const user = { userId: ada } as never;
    const alert = (about: string, over: object = {}) =>
      told(ada, 'attention', { kind: 'alert', about, tone: 'error', ...over });
    const shown = async () =>
      Object.fromEntries(
        (await topics.of(user)).topics.map((t) => [t.topic, t.devices]),
      );
    beforeEach(async () => {
      await push.turnOn(
        { userId: ada, sessionId: await signIn(ada) },
        target(phone),
        { everything: false },
      );
    });

    it('is as before until a person decides', async () => {
      expect(await shown()).toEqual({
        questions: true,
        'finished-work': false,
        applications: true,
        'sign-in-attempts': false,
      });
      expect(await alert('servers')).toEqual([phone]);
      expect(await alert('sign-in-attempts', { tone: 'warning' })).toEqual([]);
      await db
        .getRepository(PushDeviceEntity)
        .update({ userId: ada }, { everything: true });
      expect(await alert('sign-in-attempts', { tone: 'warning' })).toEqual([
        phone,
      ]);
      expect((await shown())['sign-in-attempts']).toBe(true);
    });

    it('turns one kind off for every device, and back', async () => {
      await topics.choose(user, 'applications', false);
      expect(await alert('applications', { applicationId: shop })).toEqual([]);
      expect(await alert('servers')).toEqual([phone]);
      await choices.choose(user, 'application', shop, 'important');
      expect(await alert('applications', { applicationId: shop })).toEqual([
        phone,
      ]);
      await topics.choose(user, 'questions', false);
      expect(await told(ada, 'waiting')).toEqual([]);
      await topics.choose(user, 'questions', true);
      expect(await told(ada, 'waiting')).toEqual([phone]);
      await topics.choose(user, 'sign-in-attempts', true);
      expect(await alert('sign-in-attempts', { tone: 'warning' })).toEqual([
        phone,
      ]);
      await expect(topics.choose(user, 'servers', false)).rejects.toThrow(
        'not told',
      );
    });

    it('gives a new browser what the others hear, and leaves the ones there as they are', async () => {
      const first = { userId: ada, sessionId: await signIn(ada) };
      await push.turnOn(first, target(laptop), { everything: true });
      const heard = async (sessionId: string) =>
        (await push.of(ada, sessionId))?.everything;
      const second = { userId: ada, sessionId: await signIn(ada) };
      const other = target('https://web.push.apple.com/other');
      await push.turnOn(second, other, {});
      expect(await heard(second.sessionId)).toBe(true);
      await push.turnOn(second, other, { everything: false });
      await push.turnOn(second, other, {});
      expect(await heard(second.sessionId)).toBe(false);
      await push.turnOff(ada, second.sessionId);
      await push.turnOn(first, target(laptop), { everything: false });
      await topics.choose(user, 'finished-work', true);
      expect((await told(ada, 'done')).sort()).toEqual([laptop, phone]);
      const next = { userId: ada, sessionId: await signIn(ada) };
      const added = target('https://web.push.apple.com/new');
      await push.turnOn(next, added, { everything: false });
      expect(await heard(next.sessionId)).toBe(true);
    });

    it('says that a problem is over as the person asked', async () => {
      const over = async (rangAt: Date | null) =>
        told(ada, 'done', {
          kind: 'alert',
          about: 'servers',
          tone: 'success',
          round: new Date(Date.now() - 60_000),
          rangAt,
        });
      expect(await over(new Date())).toEqual([]);
      solved = 'same';
      expect(await over(new Date())).toEqual([phone]);
      expect(await over(null)).toEqual([]);
      expect(await over(new Date(Date.now() - 3600_000))).toEqual([]);
      solved = 'inbox';
      await topics.choose(user, 'finished-work', true);
      expect(await over(new Date())).toEqual([]);
    });

    it('finds who follows an application of somebody else', async () => {
      const mate = { userId: bob } as never;
      expect(await choices.followersOf(shop, ada)).toEqual([]);
      await choices.choose(mate, 'project', project, 'all');
      expect(await choices.followersOf(shop, ada)).toEqual([]);
      await choices.choose(mate, 'application', shop, 'important');
      await choices.choose(user, 'application', shop, 'all');
      expect(await choices.followersOf(shop, ada)).toEqual([bob]);
      expect((await choices.followersOf(shop, null)).sort()).toEqual(
        [ada, bob].sort(),
      );
      guest = true;
      expect(await choices.followersOf(shop, ada)).toEqual([]);
      guest = false;
      await choices.choose(mate, 'application', shop, 'nothing');
      expect(await choices.followersOf(shop, ada)).toEqual([]);
    });
  });

  it('refuses an address that is no push service', async () => {
    const sessionId = await signIn(ada);
    await expect(
      push.turnOn({ userId: ada, sessionId }, target('https://10.0.0.1/x'), {
        everything: true,
      }),
    ).rejects.toMatchObject({ response: { code: 'PUSH_ADDRESS_REFUSED' } });
  });
});
