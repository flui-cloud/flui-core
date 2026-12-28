import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ScheduledJobEntity } from '../../applications/entities/scheduled-job.entity';
import { ScheduledJobsService } from '../../applications/services/scheduled-jobs.service';
import {
  EndedRun,
  failuresInARow,
} from '../../applications/utils/ended-runs.util';
import { InboxItemEntity } from '../entities/inbox-item.entity';
import { INBOX_KIND, INBOX_STATE, InboxNote } from '../inbox.core';
import { InboxService } from '../inbox.service';

interface ScheduledApplication {
  id: string;
  name: string;
  recipients: string[];
}

/** The owner of each application that has schedules, or the administrators when nobody owns it. */
const SCHEDULED = `
  SELECT a."id", a."name", array_agg(u."id"::text) AS "recipients"
    FROM "applications" a
    JOIN "users" u ON u."id" = a."userId" OR (a."userId" IS NULL AND u."isAdmin")
   WHERE a."deletedAt" IS NULL
     AND EXISTS (SELECT 1 FROM "scheduled_jobs" s
                  WHERE s."applicationId" = a."id" AND s."enabled")
   GROUP BY a."id", a."name"
`;

const AT_ONCE = 4;

/**
 * A scheduled run that fails has nobody watching it. One item per schedule:
 * the first failure is told, the following ones only change its count, and the
 * run that works again closes it.
 */
@Injectable()
export class InboxJobsSource {
  private readonly logger = new Logger(InboxJobsSource.name);
  private sweeping = false;

  constructor(
    @InjectRepository(ScheduledJobEntity)
    private readonly schedules: Repository<ScheduledJobEntity>,
    @InjectRepository(InboxItemEntity)
    private readonly items: Repository<InboxItemEntity>,
    private readonly jobs: ScheduledJobsService,
    private readonly inbox: InboxService,
  ) {}

  @Cron('20 */2 * * * *')
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const queue: ScheduledApplication[] =
        await this.schedules.query(SCHEDULED);
      const worker = async () => {
        for (let app = queue.shift(); app; app = queue.shift()) {
          await this.look(app);
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, worker));
    } catch (error) {
      this.logger.warn(
        `[inbox] scheduled runs not swept: ${(error as Error).message}`,
      );
    } finally {
      this.sweeping = false;
    }
  }

  private async look(app: ScheduledApplication): Promise<void> {
    try {
      const bySchedule = new Map<string, EndedRun[]>();
      for (const run of await this.jobs.endedRuns(app.id)) {
        const runs = bySchedule.get(run.schedule) ?? [];
        bySchedule.set(run.schedule, [...runs, run]);
      }
      if (bySchedule.size === 0) return;
      const told = await this.items.find({
        where: { topicKey: In([...bySchedule.keys()].map(topicOf(app))) },
      });
      for (const [schedule, runs] of bySchedule) {
        await this.tell(app, schedule, runs, told);
      }
    } catch (error) {
      this.logger.debug(
        `[inbox] runs of ${app.id} not read: ${(error as Error).message}`,
      );
    }
  }

  private async tell(
    app: ScheduledApplication,
    schedule: string,
    runs: EndedRun[],
    told: InboxItemEntity[],
  ): Promise<void> {
    const last = runs[0];
    const topicKey = topicOf(app)(schedule);
    const stale = app.recipients.filter((userId) => {
      const item = told.find(
        (i) => i.topicKey === topicKey && i.recipientUserId === userId,
      );
      if (last.succeeded) return item?.state === INBOX_STATE.FAILED;
      return !item || item.round.getTime() < last.startedAt.getTime();
    });
    if (stale.length === 0) return;
    const reason = last.succeeded
      ? null
      : await this.jobs.getRunFailure(app.id, last.jobName).catch(() => null);
    for (const recipientUserId of stale) {
      await this.inbox.put({
        ...jobNote(app, schedule, runs, reason),
        recipientUserId,
        topicKey,
      });
    }
  }
}

const topicOf =
  (app: { id: string }) =>
  (schedule: string): string =>
    `schedule:${app.id}:${schedule}`;

export function jobNote(
  app: { id: string; name: string },
  schedule: string,
  runs: EndedRun[],
  reason: string | null,
): Omit<InboxNote, 'recipientUserId' | 'topicKey'> {
  const last = runs[0];
  const about = {
    kind: INBOX_KIND.JOB,
    round: last.startedAt,
    applicationId: app.id,
    link: `/apps/applications/${app.id}/schedules`,
    linkLabel: 'View schedules',
  } as const;
  if (last.succeeded) {
    return {
      ...about,
      state: INBOX_STATE.DONE,
      tone: 'success',
      title: `${app.name}: "${schedule}" runs again`,
      body: 'The last run succeeded.',
      onlyIfThere: true,
    };
  }
  const failures = failuresInARow(runs);
  const times =
    failures > 1 ? `The last ${failures} runs failed.` : 'The run failed.';
  return {
    ...about,
    state: INBOX_STATE.FAILED,
    tone: 'error',
    title: `${app.name}: "${schedule}" failed`,
    body: reason ? `${times} ${reason}` : times,
    quietIfSame: true,
  };
}
