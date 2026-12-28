import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import {
  CreateWorkspaceJobDto,
  UpdateWorkspaceJobDto,
  WorkspaceJobDto,
  WorkspaceJobRunDto,
} from './dto/workspace.dto';
import { WorkspaceJobRunEntity } from './entities/workspace-job-run.entity';
import { WorkspaceJobEntity } from './entities/workspace-job.entity';
import { WorkspaceEntity } from './entities/workspace.entity';
import { WorkspacesService } from './workspaces.service';
import {
  JOBS_PER_WORKSPACE,
  JOB_BOUNDS,
  JOB_REASON,
  JOB_STATUS,
  nextOccurrence,
} from './workspaces.core';

const RUNS_SHOWN = 50;

/** The appointments a person makes for their own Workspace. */
@Injectable()
export class WorkspaceJobsService {
  constructor(
    @InjectRepository(WorkspaceJobEntity)
    private readonly jobs: Repository<WorkspaceJobEntity>,
    @InjectRepository(WorkspaceJobRunEntity)
    private readonly runs: Repository<WorkspaceJobRunEntity>,
    @InjectRepository(WorkspaceEntity)
    private readonly workspaces: Repository<WorkspaceEntity>,
    private readonly own: WorkspacesService,
  ) {}

  async list(
    owner: AuthenticatedUser,
    workspaceId: string,
  ): Promise<WorkspaceJobDto[]> {
    const workspace = await this.own.owned(owner, workspaceId);
    const jobs = await this.jobs.find({
      where: { workspaceId },
      order: { createdAt: 'ASC' },
    });
    return Promise.all(jobs.map((job) => this.show(job, workspace)));
  }

  async create(
    owner: AuthenticatedUser,
    workspaceId: string,
    dto: CreateWorkspaceJobDto,
  ): Promise<WorkspaceJobDto> {
    const workspace = await this.own.owned(owner, workspaceId);
    const enabled = dto.enabled ?? true;
    const draft = this.jobs.create({
      workspaceId,
      name: dto.name,
      command: dto.command,
      folder: dto.folder ?? '/work',
      cron: dto.schedule.trim(),
      timezone: dto.timezone,
      enabled,
      lateMinutes: dto.lateMinutes ?? JOB_BOUNDS.lateMinutes.usual,
      timeoutMinutes: dto.timeoutMinutes ?? JOB_BOUNDS.timeoutMinutes.usual,
      nextAt: enabled
        ? nextOccurrence(dto.schedule, dto.timezone, new Date())
        : null,
    });
    const job = await this.jobs.manager.transaction(async (m) => {
      await m.findOneOrFail(WorkspaceEntity, {
        where: { id: workspaceId },
        lock: { mode: 'pessimistic_write' },
      });
      const count = await m.countBy(WorkspaceJobEntity, { workspaceId });
      if (count >= JOBS_PER_WORKSPACE) {
        throw new BadRequestException(
          `A Workspace can have ${JOBS_PER_WORKSPACE} scheduled jobs. Delete one first.`,
        );
      }
      return m.save(draft);
    });
    return this.show(job, workspace);
  }

  /** A change starts a new round: an appointment made before it is let go. */
  async update(
    owner: AuthenticatedUser,
    workspaceId: string,
    jobId: string,
    dto: UpdateWorkspaceJobDto,
  ): Promise<WorkspaceJobDto> {
    const { workspace, job } = await this.one(owner, workspaceId, jobId);
    Object.assign(job, {
      name: dto.name ?? job.name,
      command: dto.command ?? job.command,
      folder: dto.folder ?? job.folder,
      cron: dto.schedule?.trim() ?? job.cron,
      timezone: dto.timezone ?? job.timezone,
      enabled: dto.enabled ?? job.enabled,
      lateMinutes: dto.lateMinutes ?? job.lateMinutes,
      timeoutMinutes: dto.timeoutMinutes ?? job.timeoutMinutes,
      revision: job.revision + 1,
    });
    job.nextAt = job.enabled
      ? nextOccurrence(job.cron, job.timezone, new Date())
      : null;
    await this.jobs.save(job);
    await this.runs.update(
      { jobId, status: JOB_STATUS.WAITING },
      {
        status: JOB_STATUS.CANCELLED,
        reason: JOB_REASON.CHANGED,
        finishedAt: new Date(),
      },
    );
    return this.show(job, workspace);
  }

  async remove(
    owner: AuthenticatedUser,
    workspaceId: string,
    jobId: string,
  ): Promise<void> {
    await this.one(owner, workspaceId, jobId);
    await this.jobs.delete({ id: jobId });
  }

  async pause(
    owner: AuthenticatedUser,
    workspaceId: string,
    paused: boolean,
  ): Promise<WorkspaceJobDto[]> {
    await this.own.owned(owner, workspaceId);
    await this.workspaces.update(
      { id: workspaceId },
      { jobsPausedAt: paused ? new Date() : null },
    );
    if (!paused) {
      // What went by during the pause is not caught up.
      const jobs = await this.jobs.findBy({ workspaceId, enabled: true });
      for (const job of jobs) {
        await this.jobs.update(
          { id: job.id, revision: job.revision },
          { nextAt: nextOccurrence(job.cron, job.timezone, new Date()) },
        );
      }
    }
    return this.list(owner, workspaceId);
  }

  async listRuns(
    owner: AuthenticatedUser,
    workspaceId: string,
  ): Promise<WorkspaceJobRunDto[]> {
    await this.own.owned(owner, workspaceId);
    const rows = await this.runs.find({
      where: { workspaceId },
      relations: { job: true },
      order: { dueAt: 'DESC' },
      take: RUNS_SHOWN,
    });
    return rows.map((run) => shownRun(run, run.job?.name ?? ''));
  }

  private async one(
    owner: AuthenticatedUser,
    workspaceId: string,
    jobId: string,
  ) {
    const workspace = await this.own.owned(owner, workspaceId);
    const job = await this.jobs.findOneBy({ id: jobId, workspaceId });
    if (!job) throw new NotFoundException('There is no such job');
    return { workspace, job };
  }

  private async show(
    job: WorkspaceJobEntity,
    workspace: WorkspaceEntity,
  ): Promise<WorkspaceJobDto> {
    const [last, open] = await Promise.all([
      this.runs.findOne({ where: { jobId: job.id }, order: { dueAt: 'DESC' } }),
      this.runs.findOne({
        where: { jobId: job.id, status: In([JOB_STATUS.WAITING]) },
        order: { dueAt: 'ASC' },
      }),
    ]);
    return {
      id: job.id,
      name: job.name,
      command: job.command,
      folder: job.folder,
      schedule: job.cron,
      timezone: job.timezone,
      enabled: job.enabled,
      lateMinutes: job.lateMinutes,
      timeoutMinutes: job.timeoutMinutes,
      nextAt: workspace.jobsPausedAt ? null : (open?.dueAt ?? job.nextAt),
      last: last ? shownRun(last, job.name) : null,
    };
  }
}

function shownRun(
  run: WorkspaceJobRunEntity,
  jobName: string,
): WorkspaceJobRunDto {
  return {
    id: run.id,
    jobId: run.jobId,
    jobName,
    status: run.status,
    reason: run.reason,
    dueAt: run.dueAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    exitCode: run.exitCode,
    skipped: run.skipped,
  };
}
