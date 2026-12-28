import { createECDH, randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { WebSessionEntity } from '../auth/web-session/web-session.entity';
import { WebSessionEvents } from '../auth/web-session/web-session.events';
import { InboxItemEntity } from '../inbox/entities/inbox-item.entity';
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
  let hear: (news: { id: string }) => unknown;
  const events = new WebSessionEvents();
  const sent: Array<{ to: string; message: PlannedPush['message'] }> = [];
  let answers: PushOutcome[] = [];
  const ada = randomUUID();
  const bob = randomUUID();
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
  const item = async (recipientUserId: string, state = 'waiting') => {
    const row = await db.getRepository(InboxItemEntity).save({
      recipientUserId,
      topicKey: `request:${randomUUID()}`,
      kind: 'request',
      state,
      stage: 0,
      round: new Date(),
      tone: 'info',
      title: 'Restart checkout-api',
      changedAt: new Date(),
    } as never);
    return (row as unknown as InboxItemEntity).id;
  };
  const told = async (userId: string, state?: string) => {
    sent.length = 0;
    await push.tell(await item(userId, state));
    return sent.map((s) => s.to);
  };

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      entities: [InboxItemEntity, WebSessionEntity, PushDeviceEntity],
    }).initialize();
    for (const id of [ada, bob]) {
      await db.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
        id,
        `${id}@example.test`,
      ]);
    }
    push = new PushService(
      db.getRepository(PushDeviceEntity),
      db.getRepository(InboxItemEntity),
      { onNews: (listener: typeof hear) => (hear = listener) } as never,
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
    await db.query(`DELETE FROM web_sessions WHERE "userId" = ANY($1)`, [
      [ada, bob],
    ]);
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM users WHERE id = ANY($1)`, [[ada, bob]]);
    await db?.destroy();
  });

  it('tells every browser of the person, and nobody else', async () => {
    for (const endpoint of [phone, laptop]) {
      const sessionId = await signIn(ada);
      await push.turnOn({ userId: ada, sessionId }, target(endpoint), false);
    }
    expect((await told(ada)).sort()).toEqual([laptop, phone]);
    expect(await told(bob)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('is woken by the Inbox', async () => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), false);
    sent.length = 0;
    const id = await item(ada);
    await hear({ id });
    expect(sent.map((s) => s.message)).toEqual([
      { v: 1, about: 'request', id },
    ]);
  });

  it('tells of finished work only a browser that asked for it', async () => {
    const who = { userId: ada, sessionId: await signIn(ada) };
    await push.turnOn(who, target(phone), false);
    expect(await told(ada, 'done')).toEqual([]);
    expect(await told(ada, 'failed')).toEqual([phone]);
    await push.turnOn(who, target(phone), true);
    expect(await told(ada, 'done')).toEqual([phone]);
  });

  it.each([
    ['signed out', { endedAt: new Date() }],
    ['past its end', { expiresAt: new Date(Date.now() - 1000) }],
    ['unused for too long', { lastSeenAt: new Date(Date.now() - 8 * 864e5) }],
  ])('says nothing to a browser %s', async (_how, over) => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), true);
    expect(await told(ada)).toEqual([phone]);
    await db.getRepository(WebSessionEntity).update({ id: sessionId }, over);
    expect(await told(ada)).toEqual([]);
  });

  it('forgets the browser when its sign-in ends, and when the row goes', async () => {
    const first = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId: first }, target(phone), true);
    events.ended(first);
    await new Promise((wait) => setTimeout(wait, 100));
    expect(await push.of(ada, first)).toBeNull();
    const second = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId: second }, target(phone), true);
    await db.getRepository(WebSessionEntity).delete({ id: second });
    expect(await push.of(ada, second)).toBeNull();
  });

  it('gives a browser to whoever is signed in on it now', async () => {
    const adas = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId: adas }, target(phone), true);
    const bobs = await signIn(bob);
    await push.turnOn({ userId: bob, sessionId: bobs }, target(phone), true);
    expect(await told(ada)).toEqual([]);
    expect(await told(bob)).toEqual([phone]);
  });

  it('keeps one row when two pages register at once', async () => {
    const who = { userId: ada, sessionId: await signIn(ada) };
    const same = target(phone);
    await Promise.all([1, 2, 3].map(() => push.turnOn(who, same, true)));
    expect(await told(ada)).toEqual([phone]);
  });

  it('turns off only a browser of the caller', async () => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), true);
    expect(await push.turnOff(bob, sessionId)).toBe(false);
    expect(await push.turnOff(ada, sessionId)).toBe(true);
    expect(await told(ada)).toEqual([]);
  });

  it('stops writing to an address that is gone, until the page brings a new one', async () => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), true);
    answers = ['gone'];
    await told(ada);
    expect(await push.of(ada, sessionId)).not.toBeNull();
    expect(await told(ada)).toEqual([]);
    await push.turnOn({ userId: ada, sessionId }, target(laptop), true);
    expect(await told(ada)).toEqual([laptop]);
  });

  it('says nothing to somebody who was blocked', async () => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), true);
    await db.query(`UPDATE users SET "blockedAt" = now() WHERE id = $1`, [ada]);
    expect(await told(ada)).toEqual([]);
    await db.query(`UPDATE users SET "blockedAt" = NULL WHERE id = $1`, [ada]);
    expect(await told(ada)).toEqual([phone]);
  });

  it('stops at thirty an hour, and keeps room for what waits for an answer', async () => {
    const sessionId = await signIn(ada);
    await push.turnOn({ userId: ada, sessionId }, target(phone), true);
    let heard = 0;
    for (let i = 0; i < 33; i++) heard += (await told(ada, 'done')).length;
    expect(heard).toBe(30);
    expect(await told(ada)).toEqual([phone]);
    await db
      .getRepository(PushDeviceEntity)
      .update({ sessionId }, { windowStart: new Date(Date.now() - 3601_000) });
    expect(await told(ada, 'done')).toEqual([phone]);
  });

  it('refuses an address that is no push service', async () => {
    const sessionId = await signIn(ada);
    await expect(
      push.turnOn(
        { userId: ada, sessionId },
        target('https://10.0.0.1/x'),
        true,
      ),
    ).rejects.toMatchObject({ response: { code: 'PUSH_ADDRESS_REFUSED' } });
  });
});
