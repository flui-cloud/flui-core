import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { hashOf, sessionLife } from '../auth/web-session/web-session.core';
import { WebSessionEvents } from '../auth/web-session/web-session.events';
import { InboxItemEntity } from '../inbox/entities/inbox-item.entity';
import { INBOX_KIND, INBOX_STATE } from '../inbox/inbox.core';
import { InboxService } from '../inbox/inbox.service';
import { EmailChoicesService } from '../observability/emails/email-choices.service';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { PushDeviceEntity } from './push-device.entity';
import {
  NotificationChoicesService,
  partsOf,
} from './notification-choices.service';
import { notificationTopicOf } from './notification-topics.core';
import { NotificationTopicsService } from './notification-topics.service';
import { MANY, PlannedPush, pushFor } from './push-message';
import { PushOutcome, PushSender } from './push-sender';
import { PushTarget, areBrowserKeys, isPushService } from './web-push.core';

export const PUSH_ADDRESS_REFUSED_CODE = 'PUSH_ADDRESS_REFUSED';
/** What waits for an answer keeps room that an evening of alerts cannot take. */
const MOST_PER_HOUR = { urgent: 60, other: 30 };
const TRY_AGAIN_MS = 5_000;
/** Past this many problems at once one more says nothing new: the Inbox has them. */
const TOGETHER = 3;

/**
 * Whether the same fault already rang, and how many others did just now. Only
 * problems are marked as having rung, and only what is at least as grave
 * counts: a peak must never hide the outage that follows it.
 */
const RANG = `
  SELECT count(*) FILTER (WHERE i."rangAt" > now() - interval '30 minutes' AND (
           i."id" = $2::uuid OR i."foldKey" = $3::varchar
           OR i."applicationId" IN (${partsOf('$4::uuid')})
))::int AS "same",
         count(*) FILTER (WHERE i."id" <> $2::uuid
           AND i."rangAt" > now() - interval '15 minutes')::int AS "others"
    FROM "inbox_items" i
   WHERE i."recipientUserId" = $1::uuid
     AND i."rangAt" > now() - interval '30 minutes'
     AND i."rangAs" >= $5::int
`;

const GRAVITY: Record<string, number> = { error: 3, warning: 2 };

/** The browsers of one person whose sign-in is still good, asked when sending. */
const WHERE_TO = `
  SELECT d."id", d."targetSealed", d."names"
    FROM "push_devices" d
    JOIN "web_sessions" s ON s."id" = d."sessionId" AND s."userId" = d."userId"
    JOIN "users" u ON u."id" = d."userId" AND u."blockedAt" IS NULL
   WHERE d."userId" = $1 AND d."goneAt" IS NULL AND s."endedAt" IS NULL
     AND s."expiresAt" > now() AND s."lastSeenAt" > $2
     AND ($3::uuid IS NULL OR s."id" = $3::uuid)
     AND (d."everything" OR $4::boolean)
`;

const LISTENS = `
  SELECT 1 FROM "push_devices"
   WHERE "userId" = $1 AND "goneAt" IS NULL LIMIT 1
`;

const TAKE_TURN = `
  UPDATE "push_devices" SET
    "windowCount" = CASE WHEN "windowStart" > now() - interval '1 hour'
      THEN "windowCount" + 1 ELSE 1 END,
    "windowStart" = CASE WHEN "windowStart" > now() - interval '1 hour'
      THEN "windowStart" ELSE now() END
   WHERE "id" = $1 AND ("windowStart" IS NULL
      OR "windowStart" <= now() - interval '1 hour' OR "windowCount" < $2)
  RETURNING "id"
`;

/**
 * Tells a phone or a computer that the Inbox has something new. The Inbox is
 * the record: a message that never arrives loses nothing.
 */
@Injectable()
export class PushService implements OnModuleInit {
  private readonly logger = new Logger(PushService.name);

  constructor(
    @InjectRepository(PushDeviceEntity)
    private readonly devices: Repository<PushDeviceEntity>,
    @InjectRepository(InboxItemEntity)
    private readonly items: Repository<InboxItemEntity>,
    private readonly inbox: InboxService,
    private readonly choices: NotificationChoicesService,
    private readonly topics: NotificationTopicsService,
    private readonly emails: EmailChoicesService,
    private readonly sessionEvents: WebSessionEvents,
    private readonly encryption: EncryptionService,
    private readonly sender: PushSender,
  ) {}

  onModuleInit(): void {
    this.inbox.onNews(({ id }) => this.tell(id));
    this.sessionEvents.onEnded((sessionId) =>
      this.devices.delete({ sessionId }),
    );
  }

  get publicKey(): string {
    return this.sender.publicKey;
  }

  of(userId: string, sessionId: string): Promise<PushDeviceEntity | null> {
    return this.devices.findOne({ where: { userId, sessionId } });
  }

  async turnOn(
    who: { userId: string; sessionId: string },
    target: PushTarget,
    wants: { everything?: boolean; names?: boolean },
  ): Promise<void> {
    const { names } = wants;
    if (
      !isPushService(target.endpoint) ||
      !areBrowserKeys(target.p256dh, target.auth)
    ) {
      throw new BadRequestException({
        statusCode: 400,
        code: PUSH_ADDRESS_REFUSED_CODE,
        message:
          'This browser uses a notification service that Flui does not know. Everything else keeps working.',
      });
    }
    const everything =
      (await this.topics.saidOf(who.userId, 'finished-work')) ??
      wants.everything ??
      (await this.of(who.userId, who.sessionId))?.everything ??
      (await this.topics.hearsEverything(who.userId));
    const endpointHash = hashOf(target.endpoint);
    await this.devices.manager.transaction(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `push:${endpointHash}`,
      ]);
      const rows = tx.getRepository(PushDeviceEntity);
      const same = await rows.findOne({
        where: { sessionId: who.sessionId, endpointHash },
      });
      if (same?.userId === who.userId) {
        await rows.update(
          { id: same.id },
          {
            everything,
            targetSealed: this.seal(target),
            goneAt: null,
            ...(names === undefined ? {} : { names }),
          },
        );
        return;
      }
      await rows.delete([{ sessionId: who.sessionId }, { endpointHash }]);
      await rows.insert({
        ...who,
        endpointHash,
        targetSealed: this.seal(target),
        everything,
        ...(names === undefined ? {} : { names }),
      });
    });
  }

  async turnOff(userId: string, sessionId: string): Promise<boolean> {
    const { affected } = await this.devices.delete({ userId, sessionId });
    return !!affected;
  }

  /** Which of these sign-ins are told. */
  async toldAmong(userId: string): Promise<Set<string>> {
    const rows = await this.devices.find({
      where: { userId },
      select: { id: true, sessionId: true },
    });
    return new Set(rows.map((row) => row.sessionId));
  }

  /** One message to this browser only, so a person can see it arrive. */
  test(userId: string, sessionId: string): Promise<PushOutcome[]> {
    return this.deliver(userId, sessionId, true, {
      message: { v: 1, about: 'test', id: null },
      ring: 'answer',
      ttlSeconds: 60,
      urgent: true,
    });
  }

  async tell(itemId: string, now = new Date()): Promise<PushOutcome[]> {
    const item = await this.items.findOne({ where: { id: itemId } });
    const push = item && pushFor(item, now);
    if (!item || !push) return [];
    const { recipientUserId } = item;
    const level = await this.choices.levelFor(recipientUserId, item);
    if (level === 'nothing') return [];
    const said =
      level === null
        ? await this.topics.saidOf(
            recipientUserId,
            notificationTopicOf(item, push.ring),
          )
        : null;
    if (said === false) return [];
    if (isOver(item)) {
      const solved = await this.emails.solvedFor(recipientUserId);
      if (solved === 'inbox') return [];
      if (solved === 'same' && rangFor(item)) {
        return this.deliver(recipientUserId, null, true, push);
      }
    }
    if (push.ring === 'minor' && level === 'important') return [];
    if (push.ring !== 'problem') {
      const everyone =
        push.ring === 'answer' || level === 'all' || said === true;
      return this.deliver(recipientUserId, null, everyone, push);
    }
    const once = await this.once(item, push);
    return once ? this.deliver(recipientUserId, null, true, once) : [];
  }

  /** One fault rings once, and many at the same time ring as one. */
  private once(
    item: InboxItemEntity,
    push: PlannedPush,
  ): Promise<PlannedPush | null> {
    const { id, recipientUserId } = item;
    const grave = GRAVITY[item.tone] ?? 1;
    return this.items.manager.transaction(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `push-turn:${recipientUserId}`,
      ]);
      const listening = await tx.query(LISTENS, [recipientUserId]);
      if (!listening.length) return null;
      const [{ same, others }] = await tx.query(RANG, [
        recipientUserId,
        id,
        item.foldKey,
        item.applicationId,
        grave,
      ]);
      if (same > 0 || others > TOGETHER) return null;
      await tx.query(
        `UPDATE "inbox_items" SET "rangAt" = now(), "rangAs" = $2 WHERE "id" = $1`,
        [id, grave],
      );
      return others === TOGETHER ? MANY : push;
    });
  }

  private async deliver(
    userId: string,
    sessionId: string | null,
    told: boolean,
    push: PlannedPush,
  ): Promise<PushOutcome[]> {
    const rows: DeviceRow[] = await this.devices.query(WHERE_TO, [
      userId,
      new Date(Date.now() - sessionLife().idleMs),
      sessionId,
      told,
    ]);
    return Promise.all(rows.map((row) => this.deliverTo(row, push)));
  }

  private async deliverTo(
    row: DeviceRow,
    planned: PlannedPush,
  ): Promise<PushOutcome> {
    const push = row.names ? planned : unnamed(planned);
    const [turns] = await this.devices.query(TAKE_TURN, [
      row.id,
      push.urgent ? MOST_PER_HOUR.urgent : MOST_PER_HOUR.other,
    ]);
    if (!turns.length) return 'failed';
    const target = this.open(row.targetSealed);
    let outcome = target ? await this.sender.send(target, push) : 'gone';
    if (outcome === 'failed' && target) {
      await new Promise((wait) => setTimeout(wait, TRY_AGAIN_MS).unref());
      outcome = (await this.devices.existsBy({ id: row.id }))
        ? await this.sender.send(target, push)
        : 'gone';
    }
    if (outcome === 'gone') {
      await this.devices.update({ id: row.id }, { goneAt: new Date() });
    }
    if (outcome === 'failed') {
      this.logger.warn(`[push] browser ${row.id} could not be told`);
    }
    return outcome;
  }

  private seal(target: PushTarget): string {
    return this.encryption.encrypt(
      JSON.stringify({
        endpoint: target.endpoint,
        p256dh: target.p256dh,
        auth: target.auth,
      }),
    );
  }

  private open(sealed: string): PushTarget | null {
    try {
      return JSON.parse(this.encryption.decrypt(sealed)) as PushTarget;
    } catch {
      return null;
    }
  }
}

/** A problem that was told and is solved now. */
const isOver = (item: InboxItemEntity): boolean =>
  item.kind === INBOX_KIND.ALERT && item.state === INBOX_STATE.DONE;

const rangFor = ({ rangAt, round }: InboxItemEntity): boolean =>
  !!rangAt && rangAt >= round;

interface DeviceRow {
  id: string;
  targetSealed: string;
  names: boolean;
}

function unnamed(push: PlannedPush): PlannedPush {
  const { v, about, id } = push.message;
  return { ...push, message: { v, about, id } };
}
