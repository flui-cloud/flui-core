import {
  BeforeApplicationShutdown,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { OperatorRunEntity } from './entities/operator-run.entity';
import { OperatorNewsService } from './operator-news.service';
import { OperatorRunnerService } from './operator-runner.service';
import {
  RUNS_AT_ONCE,
  RUN_LEASE_S,
  RUN_REASON,
  RUN_STATUS,
  RunFacts,
  RunReason,
  STARTS_MAX,
  TriggerKind,
  mayStart,
} from './operators.core';

/** Held while a run is chosen, so that what is counted is still true when it starts. */
const CHOOSING = 0x6f706572;
const LOOKED_AT_ONCE = 200;
/** One with a long queue does not hide those of the others. */
const EACH_OPERATOR = 20;
const DRAIN_MS = 15_000;

interface FactsRow {
  id: string;
  kind: TriggerKind;
  resumed: boolean;
  queuedAt: Date;
  runsPerDay: number;
  tokensPerDay: number;
  triesPerProblem: number;
  pauseMinutes: number;
  startedToday: string;
  tokensToday: string;
  triesToday: string;
  refusedToday: boolean;
  lastOwnEnd: Date | null;
  lastChangeEnd: Date | null;
  changeOpen: boolean;
  stillThere: boolean;
  runningHere: boolean;
  runningOwn: boolean;
}

const FACTS = `
  SELECT r."id", r."trigger"->>'kind' AS "kind", r."createdAt" AS "queuedAt",
         r."starts" > 0 AS "resumed",
         o."runsPerDay", o."tokensPerDay", o."triesPerProblem", o."pauseMinutes",
         (SELECT count(*) FROM "agent_operator_runs" x
           WHERE x."operatorId" = r."operatorId" AND x."id" <> r."id"
             AND x."startedAt" > now() - interval '1 day') AS "startedToday",
         (SELECT COALESCE(sum(u."promptTokens" + u."completionTokens"), 0)
            FROM "inference_usage_events" u
           WHERE u."userId" = r."ownerUserId"
             AND u."surface" = 'operator:' || r."operatorId"::text
             AND u."createdAt" > now() - interval '1 day') AS "tokensToday",
         (SELECT count(DISTINCT x."eventKey") FROM "agent_operator_runs" x
           WHERE x."applicationId" = r."applicationId"
             AND x."problemKey" = r."problemKey" AND x."eventKey" <> r."eventKey"
             AND x."startedAt" > now() - interval '1 day'
             AND COALESCE(x."reason", '') NOT IN ('no_access', 'no_model', 'suspended')
         ) AS "triesToday",
         EXISTS (SELECT 1 FROM "agent_operator_runs" x
                   JOIN "action_proposals" p ON p."id" = x."requestId"
                  WHERE x."applicationId" = r."applicationId"
                    AND x."problemKey" = r."problemKey"
                    AND p."status" = 'DENIED'
                    AND p."decidedAt" > now() - interval '1 day') AS "refusedToday",
         (SELECT max(x."finishedAt") FROM "agent_operator_runs" x
           WHERE x."operatorId" = r."operatorId"
             AND x."applicationId" = r."applicationId"
             AND x."startedAt" IS NOT NULL) AS "lastOwnEnd",
         (SELECT max(COALESCE(c."finishedAt", c."updatedAt"))
            FROM "agent_operator_runs" x
            JOIN "agent_commands" c ON c."proposalId" = x."requestId"
           WHERE x."applicationId" = r."applicationId") AS "lastChangeEnd",
         EXISTS (SELECT 1 FROM "agent_operator_runs" x
                   JOIN "action_proposals" p ON p."id" = x."requestId"
                   LEFT JOIN "agent_commands" c ON c."proposalId" = p."id"
                  WHERE x."applicationId" = r."applicationId"
                    AND ((p."status" = 'PENDING' AND p."expiresAt" > now())
                      OR c."status" IN ('AUTHORIZED', 'RUNNING', 'OBSERVING'))
                ) AS "changeOpen",
         CASE r."trigger"->>'kind'
           WHEN 'crash' THEN EXISTS (
             SELECT 1 FROM "crash_diagnoses" d
               JOIN "crash_diagnoses" f ON f."id"::text = r."trigger"->>'ref'
              WHERE d."applicationId" = r."applicationId"
                AND d."category" = f."category" AND d."resolvedAt" IS NULL)
           WHEN 'alert' THEN EXISTS (
             SELECT 1 FROM "alert_events" e
               JOIN "alert_events" f ON f."id"::text = r."trigger"->>'ref'
              WHERE e."applicationId" = r."applicationId"
                AND e."alertname" = f."alertname" AND e."status" = 'firing')
           ELSE true END AS "stillThere",
         EXISTS (SELECT 1 FROM "agent_operator_runs" x
                  WHERE x."applicationId" = r."applicationId"
                    AND x."status" = 'running') AS "runningHere",
         EXISTS (SELECT 1 FROM "agent_operator_runs" x
                  WHERE x."operatorId" = r."operatorId"
                    AND x."status" = 'running') AS "runningOwn"
    FROM (SELECT q.*, row_number() OVER (
                   PARTITION BY q."operatorId"
                   ORDER BY (q."trigger"->>'kind' = 'person') DESC, q."createdAt") AS "turn"
            FROM "agent_operator_runs" q
           WHERE q."status" = 'queued') r
    JOIN "agent_operators" o ON o."id" = r."operatorId"
   WHERE o."suspendedAt" IS NULL AND r."turn" <= ${EACH_OPERATOR}
   ORDER BY (r."trigger"->>'kind' = 'person') DESC, r."turn", r."createdAt"
   LIMIT ${LOOKED_AT_ONCE}
`;

/** Chooses what starts, one choice at a time in the whole installation. */
@Injectable()
export class OperatorQueueService
  implements BeforeApplicationShutdown, OnModuleDestroy
{
  private readonly logger = new Logger(OperatorQueueService.name);
  private readonly inFlight = new Set<Promise<void>>();
  private stopping = false;

  constructor(
    @InjectRepository(OperatorRunEntity)
    private readonly runs: Repository<OperatorRunEntity>,
    private readonly db: DataSource,
    private readonly runner: OperatorRunnerService,
    private readonly news: OperatorNewsService,
  ) {}

  /** Starts everything that may start now. */
  async drain(): Promise<void> {
    while (!this.stopping) {
      const run = await this.next();
      if (!run) return;
      const work: Promise<void> = this.runner
        .carryOut(run)
        .catch((error) =>
          this.logger.error(`Run ${run.id} broke off: ${String(error)}`),
        )
        .finally(() => this.inFlight.delete(work));
      this.inFlight.add(work);
    }
  }

  /** Somebody waits for this one: it does not wait for the next round. */
  wake(): void {
    void this.drain().catch((error) =>
      this.logger.warn(`Operators not started: ${(error as Error).message}`),
    );
  }

  onModuleDestroy(): void {
    this.stopping = true;
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    this.runner.stop();
    await Promise.race([
      this.idle(),
      new Promise((resolve) => setTimeout(resolve, DRAIN_MS).unref()),
    ]);
  }

  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled(this.inFlight);
  }

  private async next(): Promise<OperatorRunEntity | null> {
    const skipped: string[] = [];
    const claimed = await this.db.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock($1)', [CHOOSING]);
      await this.takeBackAbandoned(m);
      const [{ running }] = await m.query(
        `SELECT count(*)::int AS running FROM "agent_operator_runs" WHERE "status" = 'running'`,
      );
      if (running >= RUNS_AT_ONCE) return null;
      const now = new Date();
      for (const row of (await m.query(FACTS)) as FactsRow[]) {
        const decision = mayStart(factsOf(row), now);
        if (decision.go) {
          const started = await this.start(m, row.id);
          if (started) return started;
          continue;
        }
        if (!('reason' in decision)) continue;
        await this.skip(m, row.id, decision.reason);
        skipped.push(row.id);
      }
      return null;
    });
    for (const id of skipped) await this.news.skipped(id);
    return claimed
      ? this.runs.findOne({
          where: { id: claimed.id, claimToken: claimed.token },
        })
      : null;
  }

  private async start(
    m: EntityManager,
    id: string,
  ): Promise<{ id: string; token: string } | null> {
    const token = randomUUID();
    const [started] = await m.query(
      `UPDATE "agent_operator_runs"
          SET "status" = 'running', "claimToken" = $2, "starts" = "starts" + 1,
              "startedAt" = COALESCE("startedAt", now()),
              "leaseUntil" = now() + make_interval(secs => $3)
        WHERE "id" = $1 AND "status" = 'queued'
        RETURNING "id"`,
      [id, token, RUN_LEASE_S],
    );
    return started.length ? { id, token } : null;
  }

  private async skip(
    m: EntityManager,
    id: string,
    reason: RunReason,
  ): Promise<void> {
    await m.update(
      OperatorRunEntity,
      { id, status: RUN_STATUS.QUEUED },
      { status: RUN_STATUS.SKIPPED, reason, finishedAt: new Date() },
    );
  }

  /** A copy that stopped half way leaves its run to be taken up once more, then no more. */
  private async takeBackAbandoned(m: EntityManager): Promise<void> {
    await m.query(
      `UPDATE "agent_operator_runs" r
          SET "status" = 'cancelled', "reason" = $1, "finishedAt" = now(),
              "claimToken" = NULL, "leaseUntil" = NULL
         FROM "agent_operators" o
        WHERE o."id" = r."operatorId" AND o."suspendedAt" IS NOT NULL
          AND (r."status" = 'queued'
            OR (r."status" = 'running' AND r."leaseUntil" < now()))`,
      [RUN_REASON.SUSPENDED],
    );
    await m.query(
      `UPDATE "agent_operator_runs"
          SET "status" = CASE WHEN "starts" < $1 THEN 'queued' ELSE 'failed' END,
              "reason" = CASE WHEN "starts" < $1 THEN NULL ELSE $2 END,
              "finishedAt" = CASE WHEN "starts" < $1 THEN NULL ELSE now() END,
              "claimToken" = NULL, "leaseUntil" = NULL
        WHERE "status" = 'running' AND "leaseUntil" < now()`,
      [STARTS_MAX, RUN_REASON.INTERRUPTED],
    );
  }
}

export function factsOf(row: FactsRow): RunFacts {
  return {
    kind: row.kind,
    resumed: row.resumed,
    queuedAt: row.queuedAt,
    limits: {
      runsPerDay: row.runsPerDay,
      tokensPerDay: row.tokensPerDay,
      triesPerProblem: row.triesPerProblem,
      pauseMinutes: row.pauseMinutes,
    },
    startedToday: Number(row.startedToday),
    tokensToday: Number(row.tokensToday),
    triesToday: Number(row.triesToday),
    refusedToday: row.refusedToday,
    lastOwnEnd: row.lastOwnEnd,
    lastChangeEnd: row.lastChangeEnd,
    changeOpen: row.changeOpen,
    stillThere: row.stillThere,
    runningHere: row.runningHere,
    runningOwn: row.runningOwn,
  };
}
