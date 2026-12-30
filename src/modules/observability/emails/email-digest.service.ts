import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { UserEntity } from '../../auth/entities/user.entity';
import { MailSendService } from '../../mail/services/mail-send.service';
import { AlertEventEntity } from '../entities/alert-event.entity';
import { AlertAudienceService } from '../services/alert-audience.service';
import { renderDigestMail } from './email-digest.core';
import { EmailDigestEntity } from './email-digest.entity';
import type { EmailTopic } from './email-topics';

/** Held until it is sent: a second copy of Flui passes over it, and a failure gives it back. */
const HOLD = `
  SELECT "alertEventId", "topic", "own" FROM "email_digest"
   WHERE "userId" = $1 FOR UPDATE SKIP LOCKED
`;
const DONE = `
  DELETE FROM "email_digest"
   WHERE "userId" = $1 AND "alertEventId" = ANY($2::uuid[])
`;

type Kept = Pick<EmailDigestEntity, 'alertEventId' | 'topic' | 'own'>;
/** Who hears each alert, asked once for everybody the email of the day goes to. */
type Hearing = Map<string, Promise<string[]>>;

/** Keeps what happened for who wants one email a day, and sends it. */
@Injectable()
export class EmailDigestService {
  private readonly logger = new Logger(EmailDigestService.name);

  constructor(
    @InjectRepository(EmailDigestEntity)
    private readonly kept: Repository<EmailDigestEntity>,
    @InjectRepository(AlertEventEntity)
    private readonly events: Repository<AlertEventEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
    private readonly audience: AlertAudienceService,
    private readonly config: ConfigService,
    private readonly sender: MailSendService,
  ) {}

  async keep(
    alertEventId: string,
    topic: EmailTopic,
    userIds: string[],
    own: boolean,
  ): Promise<void> {
    try {
      await this.add(
        userIds.map((userId) => ({ userId, alertEventId, topic, own })),
      );
    } catch (error) {
      this.logger.warn(
        `Alert ${alertEventId} not kept for the daily email: ${(error as Error).message}`,
      );
    }
  }

  @Cron(process.env.FLUI_DAILY_EMAIL_CRON || '0 7 * * *')
  async sendDaily(): Promise<void> {
    if (!this.config.get<string>('MAIL_FROM')) return;
    const waiting: Array<{ userId: string }> = await this.kept.query(
      `SELECT DISTINCT "userId" FROM "email_digest"`,
    );
    const hearing: Hearing = new Map();
    for (const { userId } of waiting) await this.sendTo(userId, hearing);
  }

  private async sendTo(userId: string, hearing: Hearing): Promise<void> {
    try {
      await this.kept.manager.transaction(async (held) => {
        const rows: Kept[] = await held.query(HOLD, [userId]);
        if (!rows.length) return;
        await this.email(userId, rows, hearing);
        await held.query(DONE, [userId, rows.map((row) => row.alertEventId)]);
      });
    } catch (error) {
      this.logger.warn(
        `Daily email not sent, kept for the next one: ${(error as Error).message}`,
      );
    }
  }

  private async email(
    userId: string,
    rows: Kept[],
    hearing: Hearing,
  ): Promise<void> {
    const person = await this.users.findOne({
      where: { id: userId, blockedAt: IsNull() },
      select: { id: true, email: true },
    });
    if (!person?.email) return;
    const alerts = await this.stillTheirs(userId, rows, hearing);
    if (!alerts.length) return;
    const mail = renderDigestMail(
      alerts,
      this.config.get<string>('FRONTEND_URL') ??
        this.config.get<string>('DASHBOARD_URL') ??
        null,
    );
    await this.sender.send({
      from: {
        email: this.config.get<string>('MAIL_FROM') ?? '',
        name: this.config.get<string>('MAIL_FROM_NAME') ?? 'Flui',
      },
      to: [{ email: person.email }],
      ...mail,
      reference: `daily:${userId}:${new Date().toISOString().slice(0, 10)}`,
    });
  }

  private async add(rows: Partial<EmailDigestEntity>[]): Promise<void> {
    await this.kept
      .createQueryBuilder()
      .insert()
      .values(rows)
      .orIgnore()
      .execute();
  }

  /** A day is long enough to give an application away, or to lose a role. */
  private async stillTheirs(userId: string, rows: Kept[], hearing: Hearing) {
    const events = await this.events.find({
      where: { id: In(rows.map((row) => row.alertEventId)) },
    });
    const byId = new Map(events.map((event) => [event.id, event]));
    const appIds = events.flatMap((e) =>
      e.applicationId ? [e.applicationId] : [],
    );
    const owned = new Set(
      appIds.length
        ? (
            await this.applications.find({
              where: { id: In(appIds), userId },
              select: { id: true },
            })
          ).map((app) => app.id)
        : [],
    );
    const mayHear = async (alertname: string): Promise<boolean> => {
      const known =
        hearing.get(alertname) ?? this.audience.recipients(alertname);
      hearing.set(alertname, known);
      return (await known).includes(userId);
    };
    const out: Array<{ topic: EmailTopic; event: AlertEventEntity }> = [];
    for (const { alertEventId, topic, own } of rows) {
      const event = byId.get(alertEventId);
      if (!event) continue;
      const theirs = own
        ? !event.applicationId || owned.has(event.applicationId)
        : await mayHear(event.alertname);
      if (theirs) out.push({ topic: topic as EmailTopic, event });
    }
    return out;
  }
}
