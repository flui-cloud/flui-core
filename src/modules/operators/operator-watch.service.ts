import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { OperatorRunEntity } from './entities/operator-run.entity';
import { OperatorControlService } from './operator-control.service';
import { OperatorQueueService } from './operator-queue.service';
import { RUNS_KEPT_DAYS } from './operators.core';

/**
 * What went wrong lately, queued once for each Operator that watches for it and
 * whose key reaches the application. While one run waits for a problem, the same
 * problem adds no other.
 */
const QUEUE_NEW = `
  WITH news AS (
    SELECT 'crash' AS kind, d."applicationId" AS app, d."createdAt" AS at,
           'crash:' || d."id"::text AS event,
           'crash:' || d."applicationId"::text || ':' || d."category"::text AS problem,
           jsonb_build_object('kind', 'crash', 'title', d."title",
             'detail', left(d."explanation", 600), 'severity', d."severity"::text,
             'ref', d."id"::text, 'at', d."createdAt") AS trigger
      FROM "crash_diagnoses" d
     WHERE d."createdAt" > $1 AND d."resolvedAt" IS NULL
    UNION ALL
    SELECT 'alert', e."applicationId", e."startsAt",
           'alert:' || e."id"::text,
           'alert:' || e."applicationId"::text || ':' || e."alertname",
           jsonb_build_object('kind', 'alert',
             'title', COALESCE(e."annotations"->>'summary', e."alertname"),
             'detail', left(e."annotations"->>'description', 600),
             'severity', e."severity", 'ref', e."id"::text, 'at', e."startsAt")
      FROM "alert_events" e
     WHERE e."createdAt" > $1 AND e."status" = 'firing'
       AND e."applicationId" IS NOT NULL
  )
  INSERT INTO "agent_operator_runs"
    ("operatorId", "ownerUserId", "applicationId", "eventKey", "problemKey", "trigger")
  SELECT DISTINCT ON (o."id", n.problem)
         o."id", o."ownerUserId", n.app, n.event, left(n.problem, 200), n.trigger
    FROM news n
    JOIN "applications" a ON a."id" = n.app AND a."deletedAt" IS NULL
    JOIN "agent_operators" o ON o."suspendedAt" IS NULL
     AND o."watches" ? n.kind AND n.at > o."activeSince"
    JOIN "api_keys" k ON k."id" = o."keyId" AND NOT k."revoked"
     AND (a."id"::text = ANY(string_to_array(k."applicationIds", ','))
          OR a."projectId"::text = ANY(string_to_array(k."projectIds", ',')))
   WHERE NOT EXISTS (
     SELECT 1 FROM "agent_operator_runs" r
      WHERE r."operatorId" = o."id" AND r."problemKey" = left(n.problem, 200)
        AND (r."status" IN ('queued', 'running') OR r."startedAt" > n.at))
   ORDER BY o."id", n.problem, n.at DESC
  ON CONFLICT ("operatorId", "eventKey") DO NOTHING
  RETURNING "id"
`;

const LOOKS_BACK_MS = 15 * 60_000;

/** Reads the problems where they are recorded, so that one told twice, or while no copy was up, is one run. */
@Injectable()
export class OperatorWatchService {
  private readonly logger = new Logger(OperatorWatchService.name);
  private sweeping = false;

  constructor(
    @InjectRepository(OperatorRunEntity)
    private readonly runs: Repository<OperatorRunEntity>,
    private readonly control: OperatorControlService,
    private readonly queue: OperatorQueueService,
  ) {}

  @Cron('*/20 * * * * *')
  async sweep(now: Date = new Date()): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    try {
      await this.control.suspendUnfit();
      const queued: Array<{ id: string }> = await this.runs.query(QUEUE_NEW, [
        new Date(now.getTime() - LOOKS_BACK_MS),
      ]);
      await this.queue.drain();
      return queued.length;
    } catch (error) {
      this.logger.warn(`Operators not swept: ${(error as Error).message}`);
      return 0;
    } finally {
      this.sweeping = false;
    }
  }

  @Cron('0 40 4 * * *')
  async forgetOld(): Promise<void> {
    await this.runs.query(
      `DELETE FROM "agent_operator_runs"
        WHERE "createdAt" < now() - make_interval(days => $1)
          AND "status" NOT IN ('queued', 'running')`,
      [RUNS_KEPT_DAYS],
    );
  }
}
