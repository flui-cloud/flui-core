import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { readTold } from '../action-cycle/action-risks.core';
import { UserEventsGateway } from '../auth/gateway/user-events.gateway';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import {
  InboxCountsDto,
  InboxDto,
  InboxItemDto,
  InboxView,
  RequestInInbox,
  toInboxItemDto,
} from './dto/inbox.dto';
import { InboxItemEntity } from './entities/inbox-item.entity';
import {
  INBOX_KEPT_DAYS,
  INBOX_MAX_PER_PERSON,
  INBOX_STAGE,
  INBOX_STATE,
  InboxHolder,
  InboxNote,
  TITLE_MAX,
  oneLine,
  ownPath,
  requestIn,
  ringOf,
  shownState,
  uuidOrNull,
} from './inbox.core';
import { InboxReachService } from './inbox-reach.service';

export type InboxListener = (
  item: Pick<InboxItemEntity, 'id' | 'recipientUserId'>,
) => unknown;

const DAY_MS = 86_400_000;
/** Longer than the sweep looks back, or it would write again what was deleted. */
const NEVER_DELETED_BEFORE_MS = 3 * DAY_MS;

const NOW = (): string => 'now()';

const KNOWN = `($17::boolean
      OR ($19::boolean AND "inbox_items"."state" = EXCLUDED."state"))`;

const AT = `LEAST(now(), COALESCE($20::timestamptz, now()))`;

const PUT = `
  WITH before AS (
    SELECT i."state" FROM "inbox_items" i
     WHERE i."recipientUserId" = $1::uuid AND i."topicKey" = $2::varchar)
  INSERT INTO "inbox_items" (
    "recipientUserId", "topicKey", "kind", "state", "stage", "round",
    "openUntil", "tone", "title", "body", "link", "linkLabel",
    "applicationId", "projectId", "clusterId", "needs", "readAt", "changedAt",
    "rings", "foldKey", "about"
  )
  SELECT u."id", $2::varchar, $3::varchar, $4::varchar, $5::smallint,
         $6::timestamptz, $7::timestamptz, $8::varchar, $9::varchar,
         $10::varchar, $11::varchar, $12::varchar, $13::uuid, $14::uuid,
         $15::uuid, $16::jsonb, CASE WHEN $17::boolean THEN now() END,
         ${AT}, $21::varchar, $22::varchar, $23::varchar
    FROM "users" u
   WHERE u."id" = $1::uuid
     AND (NOT $18::boolean OR EXISTS (
       SELECT 1 FROM "inbox_items" i
        WHERE i."recipientUserId" = $1::uuid AND i."topicKey" = $2::varchar))
  ON CONFLICT ("topicKey", "recipientUserId") DO UPDATE SET
    "kind" = EXCLUDED."kind", "state" = EXCLUDED."state",
    "stage" = EXCLUDED."stage", "round" = EXCLUDED."round",
    "openUntil" = EXCLUDED."openUntil", "tone" = EXCLUDED."tone",
    "title" = EXCLUDED."title", "body" = EXCLUDED."body",
    "link" = EXCLUDED."link", "linkLabel" = EXCLUDED."linkLabel",
    "applicationId" = EXCLUDED."applicationId",
    "projectId" = EXCLUDED."projectId", "clusterId" = EXCLUDED."clusterId",
    "needs" = EXCLUDED."needs",
    "rings" = EXCLUDED."rings", "foldKey" = EXCLUDED."foldKey",
    "about" = EXCLUDED."about",
    "changedAt" = CASE WHEN ${KNOWN} THEN "inbox_items"."changedAt" ELSE ${AT} END,
    "readAt" = CASE WHEN ${KNOWN} THEN "inbox_items"."readAt" END,
    "archivedAt" = CASE WHEN ${KNOWN} THEN "inbox_items"."archivedAt" END,
    "removedAt" = CASE WHEN ${KNOWN} THEN "inbox_items"."removedAt" END
  WHERE (EXCLUDED."round", EXCLUDED."stage")
      > ("inbox_items"."round", "inbox_items"."stage")
  RETURNING "id", ("readAt" IS NULL AND NOT ($19::boolean AND EXISTS (
    SELECT 1 FROM before WHERE before."state" = $4::varchar))) AS "news"
`;

/**
 * What each person has to know or answer. The database is the only record: the
 * socket carries nothing but "look again", so a page that missed every event
 * is as right as one that missed none as soon as it reads.
 */
@Injectable()
export class InboxService {
  private readonly logger = new Logger(InboxService.name);
  private readonly listeners = new Set<InboxListener>();

  constructor(
    @InjectRepository(InboxItemEntity)
    private readonly items: Repository<InboxItemEntity>,
    private readonly userEvents: UserEventsGateway,
    private readonly reach: InboxReachService,
  ) {}

  /** Called for every item a person has not seen yet, after it is written. */
  onNews(listener: InboxListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Writes one item, in one statement, unless what is there is already as far.
   * Never throws: what it is about has happened whether or not it is told.
   */
  async put(note: InboxNote): Promise<string | null> {
    if (!uuidOrNull(note.recipientUserId)) return null;
    try {
      const rows: Array<{ id: string; news: boolean }> = await this.items.query(
        PUT,
        [
          note.recipientUserId,
          note.topicKey,
          note.kind,
          note.state,
          note.stage ?? INBOX_STAGE[note.state],
          note.round,
          note.openUntil ?? null,
          note.tone,
          oneLine(note.title, TITLE_MAX) ?? 'News',
          oneLine(note.body),
          ownPath(note.link),
          note.linkLabel ?? null,
          uuidOrNull(note.applicationId),
          uuidOrNull(note.projectId),
          uuidOrNull(note.clusterId),
          note.needs ? JSON.stringify(note.needs) : null,
          note.quiet ?? false,
          note.onlyIfThere ?? false,
          note.quietIfSame ?? false,
          note.at ?? null,
          ringOf(note),
          note.foldKey?.slice(0, 200) ?? null,
          note.about ?? null,
        ],
      );
      const written = rows[0];
      if (!written) return null;
      const { id, news } = written;
      this.userEvents.emitInbox(note.recipientUserId, id);
      if (news) this.tell(id, note.recipientUserId);
      return id;
    } catch (error) {
      this.logger.warn(
        `[inbox] ${note.topicKey} not written: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /** Whoever has an item about it, and what they need to read it. */
  async holdersOf(topicKey: string): Promise<InboxHolder[]> {
    return this.items.find({
      where: { topicKey },
      select: { recipientUserId: true, needs: true },
    });
  }

  async list(user: AuthenticatedUser, view: InboxView): Promise<InboxDto> {
    const readable = await this.readable(user);
    const now = new Date();
    const waiting = (i: InboxItemEntity) =>
      shownState(i, now) === INBOX_STATE.WAITING;
    const shown = readable.filter((i) => {
      if (view === 'waiting') return waiting(i);
      return view === 'archived' ? !!i.archivedAt : !i.archivedAt;
    });
    const asked = await this.requestsOf(user.userId, shown);
    return {
      ...countsOf(readable, waiting),
      items: shown.map((i) => toInboxItemDto(i, now, asked.get(i.id))),
    };
  }

  async one(user: AuthenticatedUser, id: string): Promise<InboxItemDto | null> {
    if (!uuidOrNull(user.userId)) return null;
    const item = await this.items.findOne({
      where: { id, recipientUserId: user.userId, removedAt: IsNull() },
    });
    if (!item) return null;
    const [readable] = await this.reach.readableBy(user, [item]);
    if (!readable) return null;
    const asked = await this.requestsOf(user.userId, [readable]);
    return toInboxItemDto(readable, new Date(), asked.get(readable.id));
  }

  /** By item, what is said of a request before it is answered, and all of its sentence where the title is only the start of it. */
  private async requestsOf(
    userId: string,
    items: InboxItemEntity[],
  ): Promise<Map<string, RequestInInbox>> {
    const about = new Map<string, InboxItemEntity>();
    for (const item of items) {
      const request = requestIn(item.topicKey);
      if (request) about.set(request, item);
    }
    if (!about.size) return new Map();
    const rows: Array<{
      id: string;
      action: string;
      sentence: string;
      told: unknown;
    }> = await this.items.query(
      `SELECT "id", "action", "sentence", "requester"->'told' AS told
         FROM "action_proposals"
        WHERE "id" = ANY($1::uuid[]) AND "ownerUserId" = $2`,
      [[...about.keys()], userId],
    );
    const whole = (text: string) => oneLine(text, text.length) ?? '';
    return new Map(
      rows.map(({ id, action, sentence, told }) => {
        const item = about.get(id) as InboxItemEntity;
        const { clause, ...rest } = readTold(told);
        return [
          item.id,
          {
            action,
            sentence: item.title.endsWith('…') ? whole(sentence) : undefined,
            clause: clause && whole(clause),
            ...rest,
          },
        ];
      }),
    );
  }

  async counts(user: AuthenticatedUser): Promise<InboxCountsDto> {
    const now = new Date();
    return countsOf(
      await this.readable(user),
      (i) => shownState(i, now) === INBOX_STATE.WAITING,
    );
  }

  async markRead(userId: string, ids?: string[]): Promise<number> {
    return this.change(userId, ids, { readAt: IsNull() }, { readAt: NOW });
  }

  async archive(userId: string, ids: string[]): Promise<number> {
    return this.change(
      userId,
      ids,
      { archivedAt: IsNull() },
      { archivedAt: NOW, readAt: () => `COALESCE("readAt", now())` },
    );
  }

  async unarchive(userId: string, ids: string[]): Promise<number> {
    return this.change(
      userId,
      ids,
      { archivedAt: Not(IsNull()) },
      { archivedAt: null },
    );
  }

  /** Deletes the notice and nothing else. What still waits for an answer can only be archived. */
  async remove(userId: string, id: string): Promise<void> {
    const item = await this.items.findOne({
      where: { id, recipientUserId: userId, removedAt: IsNull() },
    });
    if (!item) return;
    if (shownState(item) === INBOX_STATE.WAITING) {
      throw new ConflictException(
        'This still waits for your answer. Answer it, or archive it.',
      );
    }
    await this.change(
      userId,
      [id],
      { stage: item.stage, round: item.round },
      { removedAt: NOW },
    );
  }

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async forgetOld(at: Date = new Date()): Promise<number> {
    const old = new Date(at.getTime() - INBOX_KEPT_DAYS * DAY_MS);
    const settled = new Date(at.getTime() - NEVER_DELETED_BEFORE_MS);
    const [, aged] = await this.items.query(
      `DELETE FROM "inbox_items"
        WHERE "changedAt" < $1 OR ("removedAt" IS NOT NULL AND "changedAt" < $2)`,
      [old, settled],
    );
    const [, over] = await this.items.query(
      `DELETE FROM "inbox_items" WHERE "id" IN (
         SELECT "id" FROM (
           SELECT "id", "changedAt", row_number() OVER (
             PARTITION BY "recipientUserId" ORDER BY "changedAt" DESC, "id"
           ) AS place FROM "inbox_items"
         ) ranked WHERE place > $1 AND "changedAt" < $2)`,
      [INBOX_MAX_PER_PERSON, settled],
    );
    const gone = (aged ?? 0) + (over ?? 0);
    if (gone > 0) this.logger.log(`[inbox] ${gone} old items deleted`);
    return gone;
  }

  private async readable(user: AuthenticatedUser): Promise<InboxItemEntity[]> {
    if (!uuidOrNull(user.userId)) return [];
    const items = await this.items.find({
      where: { recipientUserId: user.userId, removedAt: IsNull() },
      order: { changedAt: 'DESC', id: 'ASC' },
      take: INBOX_MAX_PER_PERSON,
    });
    return this.reach.readableBy(user, items);
  }

  private async change(
    userId: string,
    ids: string[] | undefined,
    where: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Promise<number> {
    const { affected } = await this.items.update(
      {
        recipientUserId: userId,
        removedAt: IsNull(),
        ...(ids ? { id: In(ids) } : {}),
        ...where,
      },
      patch,
    );
    if (affected) this.userEvents.emitInbox(userId, null);
    return affected ?? 0;
  }

  private tell(id: string, recipientUserId: string): void {
    for (const listener of this.listeners) {
      void Promise.resolve()
        .then(() => listener({ id, recipientUserId }))
        .catch((error) =>
          this.logger.warn(
            `[inbox] a listener failed on ${id}: ${String(error)}`,
          ),
        );
    }
  }
}

function countsOf(
  items: InboxItemEntity[],
  waiting: (item: InboxItemEntity) => boolean,
): InboxCountsDto {
  return {
    unread: items.filter((i) => !i.readAt && !i.archivedAt).length,
    waiting: items.filter(waiting).length,
  };
}
