import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { InboxService } from '../inbox.service';
import { LastDiagnosis, diagnosisNote } from './diagnosis.note';
import { EndedOperation, operationNote } from './operation.note';

/** What one work sets off by itself. Flui also starts others on its own, backups first: those are never part of it. */
const STEPS = [
  OperationType.BUILD_APPLICATION,
  OperationType.DEPLOY_APPLICATION,
  OperationType.UPDATE_APPLICATION,
  OperationType.DELETE_APPLICATION,
  OperationType.INSTALL_CATALOG_APP,
  OperationType.UNINSTALL_CATALOG_APP,
  OperationType.RUN_RESTORE_JOB,
];

const appOf = (o: string) => `COALESCE(${o}."metadata"->>'applicationId',
             CASE WHEN ${o}."resourceType" = 'application' THEN ${o}."resourceId" END)`;

/**
 * A step of a longer work carries no actor of its own: it is the nearest one
 * the same person or key set off that was still going when it began.
 */
const PART_OF = `
    LEFT JOIN LATERAL (
      SELECT r."id", r."actorKind" FROM "infrastructure_operations" r
       WHERE e."actorKind" IS NULL AND r."actorKind" IS NOT NULL
         AND e."operationType"::text IN (${STEPS.map((s) => `'${s}'`).join(', ')})
         AND r."userId" = e."userId" AND r."id" <> e."id"
         AND r."createdAt" <= e."createdAt"
         AND r."createdAt" > e."createdAt" - interval '6 hours'
         AND COALESCE(r."completedAt", now()) >= e."createdAt"
         AND (e."app" IS NULL OR ${appOf('r')} IS NULL OR ${appOf('r')} = e."app")
         AND (e."clusterId" IS NULL OR r."metadata"->>'clusterId' IS NULL
              OR r."metadata"->>'clusterId' = e."clusterId")
       ORDER BY r."createdAt" DESC LIMIT 1
    ) root ON true`;

/** Written as in the index "IDX_infrastructure_operations_thing", which finds the earlier runs. */
const thingOf = (o: string) =>
  `COALESCE(${o}."resourceId", ${o}."resourceName", ${o}."metadata"->>'policyId')`;

const same = (o: string) => `
             ${thingOf(o)} = e."thing"
         AND ${o}."operationType" = e."operationType"
         AND ${o}."resourceId" IS NOT DISTINCT FROM e."resourceId"
         AND ${o}."resourceName" IS NOT DISTINCT FROM e."resourceName"
         AND ${o}."metadata"->>'policyId' IS NOT DISTINCT FROM e."policy"
         AND ${o}."createdAt" < e."createdAt"`;

/** An earlier failure of the same thing already rang for this person, and it has not worked since. */
const TOLD_BEFORE = `(
           e."status" = 'FAILED'
           AND EXISTS (
             SELECT 1 FROM "infrastructure_operations" b
               JOIN "inbox_items" told ON told."topicKey" = 'operation:' || b."id"::text
                AND told."recipientUserId" = u."id" AND told."rings" = 'problem'
              WHERE ${same('b')} AND b."status" = 'FAILED'
                AND b."createdAt" >= COALESCE((
                  SELECT max(w."createdAt") FROM "infrastructure_operations" w
                   WHERE ${same('w')} AND w."status" = 'COMPLETED'), '-infinity')))`;

/**
 * Operations that ended and are not told yet: to whoever started them, and a
 * failure also to the owner of the application. What an approved request
 * started is told by the request itself.
 */
const ENDED = `
  WITH ended AS (
    SELECT o."id", o."operationType", o."status", o."resourceName",
           o."resourceType", o."resourceId", o."userId", o."actorKind",
           o."errorMessage", o."createdAt",
           COALESCE(o."completedAt", o."updatedAt") AS "endedAt",
           ${appOf('o')} AS "app",
           COALESCE(o."metadata"->>'clusterId',
             CASE WHEN o."resourceType" = 'cluster' THEN o."resourceId" END) AS "clusterId",
           o."metadata"->>'applicationName' AS "appName",
           o."metadata"->>'policyId' AS "policy",
           ${thingOf('o')} AS "thing"
      FROM "infrastructure_operations" o
     WHERE o."status" IN ('COMPLETED', 'FAILED')
       AND o."updatedAt" > $1 AND o."commandId" IS NULL
  )
  SELECT e."id", u."id" AS "recipientUserId",
         (u."id"::text = e."userId") IS TRUE AS "own",
         e."operationType", e."status", e."resourceName", e."resourceType",
         e."app" AS "applicationId", COALESCE(a."name", e."appName") AS "applicationName",
         (a."id" IS NOT NULL AND a."deletedAt" IS NULL) AS "applicationThere",
         e."clusterId", e."errorMessage", e."createdAt", e."endedAt",
         COALESCE(e."actorKind", root."actorKind") IN ('key', 'agent') IS TRUE AS "byKey",
         COALESCE(e."actorKind", root."actorKind") = 'user' IS TRUE AS "byPerson",
         COALESCE(root."id", e."id") AS "rootId",
         ${TOLD_BEFORE} AS "failedBefore"
    FROM ended e
    LEFT JOIN "applications" a ON a."id"::text = e."app"
    JOIN "users" u ON u."id"::text = e."userId"
                   OR (e."status" = 'FAILED' AND u."id" = a."userId")${PART_OF}
    LEFT JOIN "inbox_items" i
      ON i."topicKey" = 'operation:' || e."id"::text AND i."recipientUserId" = u."id"
   WHERE i."id" IS NULL
      OR i."state" <> CASE e."status"::text WHEN 'FAILED' THEN 'failed' ELSE 'done' END
   ORDER BY e."endedAt" DESC
   LIMIT 200
`;

/** The last diagnosis of each kind, to the owner, or to the administrators when nobody owns the application. */
const DIAGNOSED = `
  SELECT d."id", u."id" AS "recipientUserId", d."applicationId",
         a."name" AS "applicationName", d."category"::text AS "category",
         d."severity"::text AS "severity", d."title", d."explanation",
         d."createdAt", d."resolvedAt"
    FROM (
      SELECT DISTINCT ON ("applicationId", "category") *
        FROM "crash_diagnoses"
       WHERE "createdAt" > $1 OR "resolvedAt" > $1
       ORDER BY "applicationId", "category", "createdAt" DESC
    ) d
    JOIN "applications" a ON a."id" = d."applicationId" AND a."deletedAt" IS NULL
    JOIN "users" u ON u."id" = a."userId" OR (a."userId" IS NULL AND u."isAdmin")
    LEFT JOIN "inbox_items" i
      ON i."topicKey" = 'crash:' || d."applicationId"::text || ':' || d."category"::text
     AND i."recipientUserId" = u."id"
   WHERE (i."id" IS NULL AND d."resolvedAt" IS NULL)
      OR i."round" < date_trunc('milliseconds', d."createdAt")
      OR (d."resolvedAt" IS NOT NULL AND i."state" <> 'done')
   LIMIT 200
`;

const LOOKS_BACK_MS = 24 * 60 * 60_000;

/** Tells how work ended by reading it where it is recorded, so nothing has to remember to say so. */
@Injectable()
export class InboxWorkSource {
  private readonly logger = new Logger(InboxWorkSource.name);
  private sweeping = false;

  constructor(
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    private readonly inbox: InboxService,
  ) {}

  @Cron('*/15 * * * * *')
  async sweep(now: Date = new Date()): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    const since = new Date(now.getTime() - LOOKS_BACK_MS);
    try {
      await this.tell('operations', async () => {
        const ended: EndedOperation[] = await this.operations.query(ENDED, [
          since,
        ]);
        for (const op of ended) await this.inbox.put(operationNote(op));
      });
      await this.tell('diagnoses', async () => {
        const last: LastDiagnosis[] = await this.operations.query(DIAGNOSED, [
          since,
        ]);
        for (const d of last) await this.inbox.put(diagnosisNote(d));
      });
    } finally {
      this.sweeping = false;
    }
  }

  private async tell(what: string, pass: () => Promise<void>): Promise<void> {
    try {
      await pass();
    } catch (error) {
      this.logger.warn(
        `[inbox] ${what} not swept: ${(error as Error).message}`,
      );
    }
  }
}
