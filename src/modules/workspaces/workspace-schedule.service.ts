import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { WorkspaceJobRunEntity } from './entities/workspace-job-run.entity';
import { WorkspaceJobEntity } from './entities/workspace-job.entity';
import { WorkspaceEntity } from './entities/workspace.entity';
import { WorkspaceLifecycleService } from './workspace-lifecycle.service';
import { WorkspaceNewsService } from './workspace-news.service';
import { WorkspaceOwnerService } from './workspace-owner.service';
import { WorkspaceRuntimeService } from './workspace-runtime.service';
import {
  JOB_REASON,
  JOB_STATUS,
  JOB_TRIES,
  JobReason,
  JobStatus,
  WORKSPACE_CODE,
  WORKSPACE_STATUS,
  nextOccurrence,
  overdue,
  prepareMs,
} from './workspaces.core';

const KEPT_DAYS = 90;
/** Between two tries to start a Workspace for the same appointment. */
const AGAIN_AFTER_MS = 45_000;

interface JobReport {
  state: 'absent' | 'running' | 'done' | 'interrupted' | 'unknown';
  code?: number;
  timedOut?: boolean;
}

/**
 * Keeps the appointments of Workspaces. They live in Flui, so a Workspace that
 * is off is started a little before, and the job runs at its time and not
 * earlier. Each appointment is one row, and inside the Workspace one folder:
 * between them the same appointment never runs twice, whoever asks again.
 */
@Injectable()
export class WorkspaceScheduleService {
  private readonly logger = new Logger(WorkspaceScheduleService.name);
  private readonly lastTry = new Map<string, number>();
  private busy = false;

  constructor(
    @InjectRepository(WorkspaceJobEntity)
    private readonly jobs: Repository<WorkspaceJobEntity>,
    @InjectRepository(WorkspaceJobRunEntity)
    private readonly runs: Repository<WorkspaceJobRunEntity>,
    private readonly db: DataSource,
    private readonly lifecycle: WorkspaceLifecycleService,
    private readonly runtime: WorkspaceRuntimeService,
    private readonly owners: WorkspaceOwnerService,
    private readonly news: WorkspaceNewsService,
  ) {}

  @Cron(CronExpression.EVERY_5_SECONDS)
  async sweep(now = new Date()): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.book(now);
      await this.keep(now);
    } finally {
      this.busy = false;
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async forgetOld(): Promise<void> {
    await this.runs
      .createQueryBuilder()
      .delete()
      .where(`"createdAt" < now() - make_interval(days => ${KEPT_DAYS})`)
      .execute();
  }

  /** Turns the appointments that are close into rows. A row already there stays. */
  private async book(now: Date): Promise<void> {
    const jobs = await this.jobs.find({
      where: { enabled: true },
      relations: { workspace: true },
    });
    for (const job of jobs) {
      const workspace = job.workspace;
      if (!workspace || workspace.status === WORKSPACE_STATUS.DELETING)
        continue;
      if (!job.nextAt) {
        await this.moveOn(job, nextOccurrence(job.cron, job.timezone, now));
        continue;
      }
      if (workspace.jobsPausedAt) {
        // While paused the time goes by, and nothing is caught up afterwards.
        if (job.nextAt <= now) {
          await this.moveOn(job, nextOccurrence(job.cron, job.timezone, now));
        }
        continue;
      }
      const early = prepareMs(workspace.startSeconds);
      if (job.nextAt.getTime() - now.getTime() > early) continue;
      const { latest, skipped } = overdue(
        job.cron,
        job.timezone,
        job.nextAt,
        now,
      );
      await this.runs
        .createQueryBuilder()
        .insert()
        .values({
          jobId: job.id,
          workspaceId: job.workspaceId,
          revision: job.revision,
          dueAt: latest,
          skipped,
        })
        .orIgnore()
        .execute();
      await this.moveOn(job, nextOccurrence(job.cron, job.timezone, latest));
    }
  }

  private async moveOn(job: WorkspaceJobEntity, next: Date | null) {
    await this.jobs.update(
      { id: job.id, revision: job.revision },
      { nextAt: next },
    );
  }

  private async keep(now: Date): Promise<void> {
    const open = await this.runs.find({
      where: { status: In([JOB_STATUS.WAITING, JOB_STATUS.RUNNING]) },
      relations: { job: { workspace: true } },
      order: { dueAt: 'ASC' },
    });
    await Promise.all(
      open.map((run) =>
        this.advance(run, now).catch((error) =>
          this.logger.warn(
            `Appointment ${run.id} could not be carried on: ${String(error)}`,
          ),
        ),
      ),
    );
  }

  private async advance(run: WorkspaceJobRunEntity, now: Date): Promise<void> {
    const job = run.job;
    const workspace = job?.workspace;
    if (!job || !workspace) return;
    if (run.status === JOB_STATUS.RUNNING) {
      await this.follow(run, job, workspace, now);
      return;
    }
    const refusal = await this.refusal(run, job, workspace);
    if (refusal) {
      await this.end(run, JOB_STATUS.CANCELLED, refusal);
      return;
    }
    if (now.getTime() > run.dueAt.getTime() + job.lateMinutes * 60_000) {
      await this.end(run, JOB_STATUS.MISSED, run.reason ?? this.whyLate(run));
      return;
    }
    if (workspace.status !== WORKSPACE_STATUS.RUNNING) {
      await this.wakeUp(run, workspace, now);
      return;
    }
    if (now < run.dueAt) return;
    await this.start(run, job, workspace, now);
  }

  /** Asked again at the last moment: much can change between the start and the hour. */
  private async refusal(
    run: WorkspaceJobRunEntity,
    job: WorkspaceJobEntity,
    workspace: WorkspaceEntity,
  ): Promise<JobReason | null> {
    if (!job.enabled || job.revision !== run.revision) {
      return JOB_REASON.CHANGED;
    }
    if (workspace.jobsPausedAt) return JOB_REASON.PAUSED;
    if (workspace.blockedAt) return JOB_REASON.BLOCKED;
    const owner = await this.owners.current(workspace);
    return owner ? null : JOB_REASON.ACCESS_LOST;
  }

  private whyLate(run: WorkspaceJobRunEntity): JobReason {
    const booked = run.createdAt.getTime() > run.dueAt.getTime();
    return booked ? JOB_REASON.FLUI_WAS_OFF : JOB_REASON.NOT_READY;
  }

  private async wakeUp(
    run: WorkspaceJobRunEntity,
    workspace: WorkspaceEntity,
    now: Date,
  ): Promise<void> {
    if (workspace.status === WORKSPACE_STATUS.STARTING) return;
    if (workspace.status === WORKSPACE_STATUS.DELETING) return;
    const before = this.lastTry.get(run.id) ?? 0;
    if (now.getTime() - before < AGAIN_AFTER_MS) return;
    this.lastTry.set(run.id, now.getTime());
    try {
      await this.lifecycle.takeUp(workspace.id);
    } catch (error) {
      const code =
        error instanceof HttpException
          ? (error.getResponse() as { code?: string }).code
          : undefined;
      const reason =
        code === WORKSPACE_CODE.NO_ROOM
          ? JOB_REASON.NO_ROOM
          : JOB_REASON.NOT_READY;
      await this.runs.update(
        { id: run.id, status: JOB_STATUS.WAITING },
        { reason },
      );
    }
  }

  private async start(
    run: WorkspaceJobRunEntity,
    job: WorkspaceJobEntity,
    workspace: WorkspaceEntity,
    now: Date,
  ): Promise<void> {
    const still = await this.runs.countBy({
      jobId: job.id,
      status: JOB_STATUS.RUNNING,
    });
    if (still) {
      await this.runs.update(
        { id: run.id },
        { reason: JOB_REASON.STILL_RUNNING },
      );
      return;
    }
    const { affected } = await this.runs.update(
      { id: run.id, status: JOB_STATUS.WAITING },
      {
        status: JOB_STATUS.RUNNING,
        startedAt: now,
        reason: null,
        tries: run.tries + 1,
      },
    );
    if (!affected) return;
    try {
      await this.settle(run, await this.launch(run, job, workspace));
    } catch (error) {
      // Whether it started is read from the Workspace next time, never guessed.
      this.logger.warn(`Appointment ${run.id}: ${String(error)}`);
    }
  }

  /** Asked twice for the same appointment, the Workspace starts it once. */
  private launch(
    run: WorkspaceJobRunEntity,
    job: WorkspaceJobEntity,
    workspace: WorkspaceEntity,
  ): Promise<JobReport> {
    return this.ask(
      workspace,
      [
        'workspace-job',
        'start',
        run.id,
        String(job.timeoutMinutes * 60),
        job.folder,
      ],
      job.command,
    );
  }

  private async follow(
    run: WorkspaceJobRunEntity,
    job: WorkspaceJobEntity,
    workspace: WorkspaceEntity,
    now: Date,
  ): Promise<void> {
    if (workspace.status !== WORKSPACE_STATUS.RUNNING) {
      // It went off with the job inside, and is not started again to look.
      const off =
        workspace.status === WORKSPACE_STATUS.STOPPED ||
        workspace.status === WORKSPACE_STATUS.FAILED;
      if (off) {
        await this.end(run, JOB_STATUS.UNCERTAIN, JOB_REASON.INTERRUPTED);
      }
      return;
    }
    const report = await this.read(run, workspace);
    if (report.state === 'absent') {
      // The copy of Flui that was to start it stopped before it did.
      const inTime =
        now.getTime() <= run.dueAt.getTime() + job.lateMinutes * 60_000;
      if (!inTime || run.tries >= JOB_TRIES) {
        await this.end(run, JOB_STATUS.MISSED, JOB_REASON.NOT_READY);
      } else {
        await this.runs.update(
          { id: run.id, status: JOB_STATUS.RUNNING },
          { status: JOB_STATUS.WAITING, startedAt: null },
        );
      }
      return;
    }
    const limit = (job.timeoutMinutes + 5) * 60_000;
    const late =
      !!run.startedAt && now.getTime() - run.startedAt.getTime() > limit;
    if (late && report.state !== 'done') {
      // Past every limit, whatever it says of itself: it would keep the Workspace on for good.
      await this.end(run, JOB_STATUS.UNCERTAIN, JOB_REASON.INTERRUPTED);
      return;
    }
    await this.settle(run, report);
  }

  private async settle(run: WorkspaceJobRunEntity, report: JobReport) {
    if (report.state === 'done') {
      const reason = report.timedOut
        ? JOB_REASON.TIMED_OUT
        : report.code
          ? JOB_REASON.EXIT_CODE
          : null;
      await this.end(
        run,
        reason ? JOB_STATUS.FAILED : JOB_STATUS.DONE,
        reason,
        report.code ?? null,
      );
    } else if (report.state === 'interrupted') {
      await this.end(run, JOB_STATUS.UNCERTAIN, JOB_REASON.INTERRUPTED);
    }
  }

  private async end(
    run: WorkspaceJobRunEntity,
    status: JobStatus,
    reason: JobReason | null,
    exitCode: number | null = null,
  ): Promise<void> {
    const { affected } = await this.runs.update(
      { id: run.id, status: In([JOB_STATUS.WAITING, JOB_STATUS.RUNNING]) },
      { status, reason, exitCode, finishedAt: new Date() },
    );
    this.lastTry.delete(run.id);
    if (!affected) return;
    if (run.job?.workspace) {
      // The time without use counts from the end of the job.
      await this.db
        .getRepository(WorkspaceEntity)
        .update({ id: run.workspaceId }, { lastUsedAt: new Date() });
    }
    await this.tell(run, status, reason);
  }

  private async tell(
    run: WorkspaceJobRunEntity,
    status: JobStatus,
    reason: JobReason | null,
  ): Promise<void> {
    if (status === JOB_STATUS.CANCELLED) return;
    if (!run.job?.workspace) return;
    await this.news.jobEnded(run.job.workspace, run.job, {
      status,
      reason,
      dueAt: run.dueAt,
    });
  }

  private async read(
    run: WorkspaceJobRunEntity,
    workspace: WorkspaceEntity,
  ): Promise<JobReport> {
    try {
      return await this.ask(workspace, ['workspace-job', 'read', run.id]);
    } catch {
      return { state: 'unknown' };
    }
  }

  private async ask(
    workspace: WorkspaceEntity,
    command: string[],
    input?: string,
  ): Promise<JobReport> {
    return JSON.parse(
      await this.runtime.run(workspace, command, input),
    ) as JobReport;
  }
}
