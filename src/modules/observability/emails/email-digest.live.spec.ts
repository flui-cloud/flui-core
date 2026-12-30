jest.mock('../../mail/services/mail-send.service', () => ({
  MailSendService: class MailSendService {},
}));

import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { EmailDigestEntity } from './email-digest.entity';
import { EmailDigestService } from './email-digest.service';

/** What was kept is taken once, by the database, whoever asks. */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;

live('the daily email on Postgres', () => {
  let db: DataSource;
  let service: EmailDigestService;
  const ada = randomUUID();
  const app = randomUUID();
  const events = [randomUUID(), randomUUID()];
  const sent: Array<{ to: unknown; subject: string; text: string }> = [];
  let owned: string[] = [];
  let hearing: string[] = [];
  let refuse = false;

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      entities: [EmailDigestEntity],
    }).initialize();
    await db.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
      ada,
      `${ada}@example.test`,
    ]);
    for (const id of events) {
      await db.query(
        `INSERT INTO alert_events (id, fingerprint, "startsAt", "lastSeenAt", status, alertname, severity)
         VALUES ($1, $2, now(), now(), 'firing', 'FluiNodeDown', 'critical')`,
        [id, id.slice(0, 20)],
      );
    }
    const event = (id: string) => ({
      id,
      alertname: 'FluiNodeDown',
      severity: 'critical',
      status: 'firing',
      startsAt: new Date(),
      annotations: { summary: `trouble ${id}` },
      applicationId: id === events[1] ? app : null,
    });
    service = new EmailDigestService(
      db.getRepository(EmailDigestEntity),
      { find: async () => events.map(event) } as never,
      { find: async () => owned.map((id) => ({ id })) } as never,
      {
        findOne: async () => ({ id: ada, email: 'ada@example.test' }),
      } as never,
      { recipients: async () => hearing } as never,
      {
        get: (key: string) =>
          key === 'MAIL_FROM' ? 'flui@example.test' : undefined,
      } as never,
      {
        send: async (mail: (typeof sent)[number]) => {
          if (refuse) throw new Error('provider down');
          sent.push(mail);
        },
      } as never,
    );
  });

  beforeEach(async () => {
    sent.length = 0;
    refuse = false;
    owned = [app];
    hearing = [ada];
    await db.query(`DELETE FROM email_digest WHERE "userId" = $1`, [ada]);
    await service.keep(events[0], 'servers', [ada], false);
    await service.keep(events[0], 'servers', [ada], false);
    await service.keep(events[1], 'applications', [ada], true);
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM alert_events WHERE id = ANY($1)`, [events]);
    await db?.query(`DELETE FROM users WHERE id = $1`, [ada]);
    await db?.destroy();
  });

  it('sends all of it once, even when two ask together', async () => {
    await Promise.all([service.sendDaily(), service.sendDaily()]);
    await service.sendDaily();
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual([{ email: 'ada@example.test' }]);
    expect(sent[0].subject).toBe('Today: 2 alerts since your last daily email');
  });

  it('keeps it for the next one when it cannot be sent', async () => {
    refuse = true;
    await service.sendDaily();
    refuse = false;
    await service.sendDaily();
    expect(sent[0].subject).toContain('2 alerts');
  });

  it('leaves out what is no longer the person’s to know', async () => {
    owned = [];
    await service.sendDaily();
    expect(sent[0].text).toContain(events[0]);
    expect(sent[0].text).not.toContain(events[1]);
    await service.keep(events[0], 'servers', [ada], false);
    hearing = [];
    await service.sendDaily();
    expect(sent).toHaveLength(1);
  });
});
