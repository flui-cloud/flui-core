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
import { InboxService } from '../inbox/inbox.service';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { PushDeviceEntity } from './push-device.entity';
import { PlannedPush, pushFor } from './push-message';
import { PushOutcome, PushSender } from './push-sender';
import { PushTarget, areBrowserKeys, isPushService } from './web-push.core';

export const PUSH_ADDRESS_REFUSED_CODE = 'PUSH_ADDRESS_REFUSED';
/** What waits for an answer keeps room that an evening of alerts cannot take. */
const MOST_PER_HOUR = { urgent: 60, other: 30 };
const TRY_AGAIN_MS = 5_000;

/** The browsers of one person whose sign-in is still good, asked when sending. */
const WHERE_TO = `
  SELECT d."id", d."targetSealed"
    FROM "push_devices" d
    JOIN "web_sessions" s ON s."id" = d."sessionId" AND s."userId" = d."userId"
    JOIN "users" u ON u."id" = d."userId" AND u."blockedAt" IS NULL
   WHERE d."userId" = $1 AND d."goneAt" IS NULL AND s."endedAt" IS NULL
     AND s."expiresAt" > now() AND s."lastSeenAt" > $2
     AND ($3::uuid IS NULL OR s."id" = $3::uuid)
     AND (d."everything" OR $4::boolean)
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
    everything: boolean,
  ): Promise<void> {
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
          { everything, targetSealed: this.seal(target), goneAt: null },
        );
        return;
      }
      await rows.delete([{ sessionId: who.sessionId }, { endpointHash }]);
      await rows.insert({
        ...who,
        endpointHash,
        targetSealed: this.seal(target),
        everything,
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
    return this.deliver(userId, sessionId, {
      message: { v: 1, about: 'test', id: null },
      ttlSeconds: 60,
      urgent: true,
    });
  }

  async tell(itemId: string, now = new Date()): Promise<PushOutcome[]> {
    const item = await this.items.findOne({ where: { id: itemId } });
    const push = item && pushFor(item, now);
    return push ? this.deliver(item.recipientUserId, null, push) : [];
  }

  private async deliver(
    userId: string,
    sessionId: string | null,
    push: PlannedPush,
  ): Promise<PushOutcome[]> {
    const rows: Array<{ id: string; targetSealed: string }> =
      await this.devices.query(WHERE_TO, [
        userId,
        new Date(Date.now() - sessionLife().idleMs),
        sessionId,
        push.message.about !== 'news',
      ]);
    return Promise.all(rows.map((row) => this.deliverTo(row, push)));
  }

  private async deliverTo(
    row: { id: string; targetSealed: string },
    push: PlannedPush,
  ): Promise<PushOutcome> {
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
