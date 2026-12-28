import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { InboxService } from '../inbox.service';
import { LastDiagnosis, diagnosisNote } from './diagnosis.note';
import { EndedOperation, operationNote } from './operation.note';

/**
 * Operations that ended and are not told yet: to whoever started them, and a
 * failure also to the owner of the application. What an approved request
 * started is told by the request itself.
 */
const ENDED = `
  WITH ended AS (
    SELECT o."id", o."operationType", o."status", o."resourceName",
           o."resourceType", o."userId", o."errorMessage", o."createdAt",
           COALESCE(o."completedAt", o."updatedAt") AS "endedAt",
           COALESCE(o."metadata"->>'applicationId',
             CASE WHEN o."resourceType" = 'application' THEN o."resourceId" END) AS "app",
           COALESCE(o."metadata"->>'clusterId',
             CASE WHEN o."resourceType" = 'cluster' THEN o."resourceId" END) AS "clusterId",
           o."metadata"->>'applicationName' AS "appName"
      FROM "infrastructure_operations" o
     WHERE o."status" IN ('COMPLETED', 'FAILED')
       AND o."updatedAt" > $1 AND o."commandId" IS NULL
  )
  SELECT e."id", u."id" AS "recipientUserId",
         (u."id"::text = e."userId") IS TRUE AS "own",
         e."operationType", e."status", e."resourceName", e."resourceType",
         e."app" AS "applicationId", COALESCE(a."name", e."appName") AS "applicationName",
         (a."id" IS NOT NULL AND a."deletedAt" IS NULL) AS "applicationThere",
         e."clusterId", e."errorMessage", e."createdAt", e."endedAt"
    FROM ended e
    LEFT JOIN "applications" a ON a."id"::text = e."app"
    JOIN "users" u ON u."id"::text = e."userId"
                   OR (e."status" = 'FAILED' AND u."id" = a."userId")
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
