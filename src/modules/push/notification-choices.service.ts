import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CATALOG_INSTALL_LABEL } from '../applications/services/application-grouping.core';
import { ApplicationsRepository } from '../applications/repositories/applications.repository';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import {
  NotificationAboutDto,
  NotificationChoiceDto,
  NotifyAbout,
} from './dto/push.dto';
import {
  NotificationChoiceEntity,
  NotifyLevel,
} from './notification-choice.entity';

const installOf = (app: string) =>
  `COALESCE(${app}."metadata"::jsonb->>'catalogInstallId', ${app}."labels"::jsonb->>'${CATALOG_INSTALL_LABEL}')`;

/** An app installed in several parts is one app to a person: a choice about a part is about them all. */
export const partsOf = (id: string): string => `
  SELECT part."id" FROM "applications" app JOIN "applications" part
      ON part."id" = app."id" OR ${installOf('part')} = ${installOf('app')}
   WHERE app."id" = ${id}`;

const NAMED = `COALESCE(
    (SELECT ci."displayName" FROM "catalog_installs" ci WHERE ci."id"::text = ${installOf('a')}),
    a."name")`;

const LISTED = `
  SELECT CASE WHEN c."applicationId" IS NULL THEN 'project' ELSE 'application' END AS "about",
         COALESCE(c."applicationId", c."projectId") AS "id",
         COALESCE(${NAMED}, p."name") AS "name", c."level"
    FROM "notification_choices" c
    LEFT JOIN "applications" a ON a."id" = c."applicationId" AND a."deletedAt" IS NULL
    LEFT JOIN "projects" p ON p."id" = c."projectId"
   WHERE c."userId" = $1 AND COALESCE(a."id", p."id") IS NOT NULL
   ORDER BY 1 DESC, lower(COALESCE(${NAMED}, p."name"))
`;

const ABOUT = `
  SELECT 'application' AS "about", a."id", ${NAMED} AS "name",
         (SELECT c."level" FROM "notification_choices" c
           WHERE c."userId" = $1 AND c."applicationId" IN (${partsOf('a."id"')})
           LIMIT 1) AS "level"
    FROM "applications" a
   WHERE a."id" = $2::uuid
  UNION ALL
  SELECT 'project', p."id", p."name", c."level"
    FROM "projects" p LEFT JOIN "notification_choices" c
      ON c."projectId" = p."id" AND c."userId" = $1
   WHERE p."id" = $3::uuid
      OR p."id" = (SELECT a."projectId" FROM "applications" a WHERE a."id" = $2::uuid)
`;

const FOR_ITEM = `
  SELECT c."level" FROM "notification_choices" c
   WHERE c."userId" = $1
     AND (c."applicationId" IN (${partsOf('$2::uuid')}) OR c."projectId" = COALESCE(
       (SELECT a."projectId" FROM "applications" a WHERE a."id" = $2::uuid), $3::uuid))
   ORDER BY c."applicationId" IS NULL
   LIMIT 1
`;

/** Only who chose the application itself: a choice about a project is about one's own apps in it. */
const FOLLOWERS = `
  SELECT DISTINCT u."id" AS "userId", u."email", u."role", u."isAdmin"
    FROM "notification_choices" c JOIN "users" u ON u."id" = c."userId"
   WHERE c."applicationId" IN (${partsOf('$1::uuid')})
     AND c."level" <> 'nothing' AND c."userId" IS DISTINCT FROM $2::uuid
     AND u."blockedAt" IS NULL
`;

/** The person's own choices, and nobody else's to read or change. */
@Injectable()
export class NotificationChoicesService {
  constructor(
    @InjectRepository(NotificationChoiceEntity)
    private readonly choices: Repository<NotificationChoiceEntity>,
    private readonly applications: ApplicationsRepository,
    private readonly access: ApplicationAccessService,
  ) {}

  list(userId: string): Promise<NotificationChoiceDto[]> {
    return this.choices.query(LISTED, [userId]);
  }

  /** An application comes with its project: either may be the one to silence. */
  async about(
    user: AuthenticatedUser,
    about: NotifyAbout,
    id: string,
  ): Promise<NotificationAboutDto[]> {
    if (!(await this.there(user, about, id))) throw gone(about);
    const rows: Array<NotificationAboutDto & { level: NotifyLevel | null }> =
      await this.choices.query(ABOUT, [
        user.userId,
        about === 'application' ? id : null,
        about === 'project' ? id : null,
      ]);
    return rows.map(({ level, ...row }) => ({
      ...row,
      level: level ?? undefined,
    }));
  }

  /** The application's own, or its project's; null when the person chose neither. */
  async levelFor(
    userId: string,
    about: { applicationId: string | null; projectId: string | null },
  ): Promise<NotifyLevel | null> {
    if (!about.applicationId && !about.projectId) return null;
    const [row] = await this.choices.query(FOR_ITEM, [
      userId,
      about.applicationId,
      about.projectId,
    ]);
    return row?.level ?? null;
  }

  /** Who shares an application, asked to hear about it and may still see it. */
  async followersOf(
    applicationId: string,
    ownerUserId: string | null,
  ): Promise<string[]> {
    const rows: AuthenticatedUser[] = await this.choices.query(FOLLOWERS, [
      applicationId,
      ownerUserId,
    ]);
    if (!rows.length) return [];
    const people = rows.map((row) => ({ ...row, roles: {} }));
    const apps = await this.applications.findByIdsLite([applicationId]);
    const sees = await Promise.all(
      people.map(
        async (person) =>
          (await this.access.filterReadable(person, apps)).length > 0 &&
          !(await this.access.isSandboxGuest(person)),
      ),
    );
    return people.filter((_, i) => sees[i]).map((p) => p.userId);
  }

  async choose(
    user: AuthenticatedUser,
    about: NotifyAbout,
    id: string,
    level: NotifyLevel,
  ): Promise<void> {
    if (!(await this.there(user, about, id))) throw gone(about);
    const column = columnOf(about);
    if (about === 'application') await this.forgetParts(user.userId, id, id);
    await this.choices.query(
      `INSERT INTO "notification_choices" ("userId", "${column}", "level")
       VALUES ($1, $2, $3)
       ON CONFLICT ("userId", "${column}") DO UPDATE SET "level" = EXCLUDED."level"`,
      [user.userId, id, level],
    );
  }

  /** Back to what each device does on its own. */
  async forget(userId: string, about: NotifyAbout, id: string): Promise<void> {
    if (about === 'application') await this.forgetParts(userId, id);
    await this.choices.delete({ userId, [columnOf(about)]: id });
  }

  private async forgetParts(
    userId: string,
    id: string,
    but: string | null = null,
  ): Promise<void> {
    await this.choices.query(
      `DELETE FROM "notification_choices"
        WHERE "userId" = $1 AND "applicationId" IS DISTINCT FROM $3::uuid
          AND "applicationId" IN (${partsOf('$2::uuid')})`,
      [userId, id, but],
    );
  }

  private async there(
    user: AuthenticatedUser,
    about: NotifyAbout,
    id: string,
  ): Promise<boolean> {
    if (about === 'project') {
      const rows = await this.choices.query(
        `SELECT 1 FROM "projects" WHERE "id" = $1`,
        [id],
      );
      return rows.length > 0;
    }
    const apps = await this.applications.findByIdsLite([id]);
    return (await this.access.filterReadable(user, apps)).length > 0;
  }
}

const columnOf = (about: NotifyAbout) =>
  about === 'application' ? 'applicationId' : 'projectId';

const gone = (about: NotifyAbout) =>
  new NotFoundException(`That ${about} is not there`);
