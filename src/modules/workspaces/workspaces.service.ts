import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomInt, randomUUID } from 'node:crypto';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  Not,
  Repository,
} from 'typeorm';
import { workspaceImage } from '../../config/workspace-image.config';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import {
  ClusterEntity,
  ClusterStatus,
} from '../infrastructure/clusters/entities/cluster.entity';
import { ProjectEntity } from '../projects/entities/project.entity';
import {
  CreateWorkspaceDto,
  InstallationWorkspaceDto,
  UpdateWorkspaceDto,
  WorkspaceAgentDto,
  WorkspaceDto,
  WorkspaceFolderDto,
  WorkspaceOptionsDto,
} from './dto/workspace.dto';
import { WorkspaceJobEntity } from './entities/workspace-job.entity';
import { WorkspaceProjectEntity } from './entities/workspace-project.entity';
import {
  WorkspaceActivity,
  WorkspaceEntity,
} from './entities/workspace.entity';
import {
  FIRST_UID,
  LAST_UID,
  WORKSPACE_SIZES,
  WorkspaceSize,
  workspaceNamespace,
} from './workspace-manifests';
import { plansMayChat } from './workspace-chat.core';
import { WorkspaceKeyService } from './workspace-key.service';
import {
  WorkspaceLifecycleService,
  refused,
} from './workspace-lifecycle.service';
import { WorkspaceOwnerService } from './workspace-owner.service';
import { WorkspaceRuntimeService } from './workspace-runtime.service';
import {
  AGENTS,
  AGENT_NAMES,
  FILES_BOUNDS,
  IDLE_BOUNDS,
  WORKSPACE_CODE,
  WORKSPACE_REASON,
  WORKSPACE_STATUS,
  agentsSaid,
  foldersSaid,
  namedRunning,
  prepareMs,
} from './workspaces.core';

const USUAL_MAX = 2;
const FRESH_MS = 5_000;

/** How many one person may have. 0 turns them off, and so does having no environment to run. */
export function workspacesPerPerson(env = process.env): number {
  if (!workspaceImage(env)) return 0;
  const set = env.WORKSPACES_PER_PERSON?.trim();
  if (!set) return USUAL_MAX;
  const value = Number(set);
  return Number.isInteger(value) && value >= 0 ? value : USUAL_MAX;
}

/** A person's own Workspaces. Those of others are not there for them. */
@Injectable()
export class WorkspacesService {
  private readonly logger = new Logger(WorkspacesService.name);

  constructor(
    @InjectRepository(WorkspaceEntity)
    private readonly workspaces: Repository<WorkspaceEntity>,
    @InjectRepository(WorkspaceProjectEntity)
    private readonly links: Repository<WorkspaceProjectEntity>,
    @InjectRepository(WorkspaceJobEntity)
    private readonly jobs: Repository<WorkspaceJobEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ProjectEntity)
    private readonly projects: Repository<ProjectEntity>,
    private readonly db: DataSource,
    private readonly access: ApplicationAccessService,
    private readonly lifecycle: WorkspaceLifecycleService,
    private readonly runtime: WorkspaceRuntimeService,
    private readonly keys: WorkspaceKeyService,
    private readonly owners: WorkspaceOwnerService,
  ) {}

  async options(user: AuthenticatedUser): Promise<WorkspaceOptionsDto> {
    const max = workspacesPerPerson();
    const allowed = max > 0 && (await this.owners.mayUse(user));
    const clusters = allowed ? await this.usableClusters() : [];
    return {
      allowed,
      max,
      sizes: Object.entries(WORKSPACE_SIZES).map(([name, size]) => ({
        name: name as WorkspaceSize,
        label: size.label,
        cpus: size.cpu / 1000,
        memoryMi: size.memoryMi,
      })),
      clusters: await Promise.all(
        clusters.map(async ({ id, name }) => ({
          id,
          name,
          ready: await this.runtime.isolated(id).catch(() => false),
        })),
      ),
      claudePlanInChat: plansMayChat(),
    };
  }

  async list(user: AuthenticatedUser): Promise<WorkspaceDto[]> {
    const mine = await this.workspaces.find({
      where: { ownerUserId: user.userId },
      relations: { cluster: true },
      order: { createdAt: 'ASC' },
    });
    return Promise.all(mine.map((w) => this.show(w)));
  }

  /** Looks inside when it is on: the last look of the watch can be a minute old. */
  async get(user: AuthenticatedUser, id: string): Promise<WorkspaceDto> {
    const workspace = await this.owned(user, id);
    const seen = Date.parse(workspace.activity?.at ?? '') || 0;
    if (
      workspace.status === WORKSPACE_STATUS.RUNNING &&
      Date.now() - seen > FRESH_MS
    ) {
      workspace.activity =
        (await this.runtime.activity(workspace)) ?? workspace.activity;
    }
    return this.show(workspace);
  }

  async create(
    owner: AuthenticatedUser,
    dto: CreateWorkspaceDto,
  ): Promise<WorkspaceDto> {
    const max = workspacesPerPerson();
    if (max === 0) {
      throw new ForbiddenException({
        statusCode: 403,
        code: WORKSPACE_CODE.OFF,
        message: 'Workspaces are turned off on this installation.',
      });
    }
    await this.assertMayUse(owner);
    await this.assertNotTooMany(this.db.manager, owner, max);
    const cluster = (await this.usableClusters()).find(
      (c) => c.id === dto.clusterId,
    );
    if (!cluster) throw new NotFoundException('There is no such cluster');
    const projectIds = dto.projectIds ?? [];
    await this.assertProjects(owner, projectIds);
    const id = randomUUID();
    const draft = this.workspaces.create({
      id,
      ownerUserId: owner.userId,
      ownerRoles: rolesOf(owner),
      clusterId: cluster.id,
      name: dto.name,
      namespace: workspaceNamespace(id),
      size: dto.size ?? 'small',
      filesGb: dto.filesGb ?? FILES_BOUNDS.usual,
      idleMinutes: dto.idleMinutes ?? IDLE_BOUNDS.usual,
      keepOn: dto.keepOn ?? false,
    });
    await this.lifecycle.assertCanStart(draft);
    // Two asked for at the same moment would otherwise both count as the last one.
    await this.db.transaction(async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        'workspaces:create',
      ]);
      await this.assertNotTooMany(m, owner, max);
      draft.uid = await this.freeUid(m, cluster.id);
      await m.insert(WorkspaceEntity, draft);
    });
    await this.link(id, projectIds);
    await this.lifecycle.takeUp(id);
    return this.get(owner, id);
  }

  async update(
    owner: AuthenticatedUser,
    id: string,
    dto: UpdateWorkspaceDto,
  ): Promise<WorkspaceDto> {
    const workspace = await this.owned(owner, id);
    const resized = dto.size && dto.size !== workspace.size;
    if (resized && workspace.status !== WORKSPACE_STATUS.STOPPED) {
      throw refused(
        WORKSPACE_CODE.BUSY,
        `Turn ${workspace.name} off before changing its size.`,
      );
    }
    const patch = Object.fromEntries(
      (['name', 'size', 'idleMinutes', 'keepOn'] as const)
        .filter((field) => dto[field] !== undefined)
        .map((field) => [field, dto[field]]),
    );
    if (Object.keys(patch).length) {
      await this.workspaces.update({ id }, patch);
    }
    if (dto.projectIds) {
      await this.assertProjects(owner, dto.projectIds);
      await this.links.delete({ workspaceId: id });
      await this.link(id, dto.projectIds);
      const now = await this.owned(owner, id);
      if (now.status === WORKSPACE_STATUS.RUNNING) {
        await this.keys.handOver(now, owner);
      } else await this.keys.narrow(now, owner);
    }
    return this.get(owner, id);
  }

  async start(owner: AuthenticatedUser, id: string): Promise<WorkspaceDto> {
    await this.opened(owner, id);
    await this.lifecycle.takeUp(id);
    return this.get(owner, id);
  }

  /**
   * An opening by its owner, who is asked again whether they may, and whose
   * present roles are kept for the time they are away.
   */
  async opened(owner: AuthenticatedUser, id: string): Promise<WorkspaceEntity> {
    const workspace = await this.owned(owner, id);
    await this.assertMayUse(owner);
    await this.workspaces.update({ id }, { ownerRoles: rolesOf(owner) });
    return workspace;
  }

  /** Whether its programs have a key for Flui: only with a project to use it on. */
  reachesFlui(id: string): Promise<boolean> {
    return this.links.existsBy({ workspaceId: id });
  }

  /** Something running is named, and stopped only once its owner says so. */
  async stop(
    owner: AuthenticatedUser,
    id: string,
    force: boolean,
  ): Promise<WorkspaceDto> {
    const workspace = await this.owned(owner, id);
    if (!force && workspace.status === WORKSPACE_STATUS.RUNNING) {
      const [activity, uses] = await Promise.all([
        this.runtime.activity(workspace),
        this.lifecycle.countUses(id),
      ]);
      const busy = activity?.busy ?? [];
      if (busy.length || uses.jobs) {
        throw refused(
          WORKSPACE_CODE.BUSY,
          'Something is still running in it, and stopping ends it.',
          { running: namedRunning(busy), jobs: uses.jobs },
        );
      }
    }
    await this.lifecycle.stop(id);
    return this.get(owner, id);
  }

  /** Ends one terminal. A program in front of it is ended only once its owner says so. */
  async closeTerminal(
    owner: AuthenticatedUser,
    id: string,
    name: string,
    force: boolean,
  ): Promise<WorkspaceDto> {
    const workspace = await this.on(owner, id);
    const now = await this.look(workspace);
    const terminal = now.terminals.find((t) => t.name === name);
    if (terminal) {
      if (!force && !(await this.runtime.atRest(workspace, name))) {
        throw refused(
          WORKSPACE_CODE.BUSY,
          `Something is still running in ${name}, and closing ends it.`,
        );
      }
      await this.runtime
        .endTerminal(workspace, name)
        .catch((error) =>
          this.logger.debug(`Workspace ${id}, ${name}: ${String(error)}`),
        );
      workspace.activity = await this.look(workspace);
      if (workspace.activity.terminals.some((t) => t.name === name)) {
        throw new ServiceUnavailableException(
          `${name} did not close. Try again in a moment.`,
        );
      }
    }
    return this.show(workspace);
  }

  private async look(workspace: WorkspaceEntity): Promise<WorkspaceActivity> {
    const seen = await this.runtime.activity(workspace);
    if (seen) return seen;
    throw new ServiceUnavailableException(
      `${workspace.name} did not answer as expected. Try again, or turn it off and on.`,
    );
  }

  async remove(
    owner: AuthenticatedUser,
    id: string,
    typed: string,
  ): Promise<void> {
    const workspace = await this.owned(owner, id);
    if (typed.trim() !== workspace.name) {
      throw new BadRequestException(
        `Type ${workspace.name} to delete it with its files.`,
      );
    }
    await this.lifecycle.remove(id);
  }

  async agents(
    owner: AuthenticatedUser,
    id: string,
  ): Promise<WorkspaceAgentDto[]> {
    const workspace = await this.on(owner, id);
    const installed = await this.ask(
      workspace,
      ['workspace-client', 'list'],
      agentsSaid,
      60_000,
    );
    return AGENT_NAMES.map((name) => ({
      name,
      label: AGENTS[name].label,
      maker: AGENTS[name].maker,
      version: installed[name] ?? null,
      planInChat: name !== 'claude' || plansMayChat(),
    }));
  }

  async folders(
    owner: AuthenticatedUser,
    id: string,
  ): Promise<WorkspaceFolderDto[]> {
    const workspace = await this.on(owner, id);
    return this.ask(workspace, ['workspace-folders', 'list'], foldersSaid);
  }

  private async ask<T>(
    workspace: WorkspaceEntity,
    command: string[],
    read: (answer: string) => T,
    limitMs?: number,
  ): Promise<T> {
    try {
      return read(await this.runtime.run(workspace, command, '', limitMs));
    } catch (error) {
      this.logger.debug(`Workspace ${workspace.id}: ${String(error)}`);
      throw new ServiceUnavailableException(
        `${workspace.name} did not answer as expected. Try again, or turn it off and on.`,
      );
    }
  }

  async all(): Promise<InstallationWorkspaceDto[]> {
    const rows = await this.workspaces.find({
      where: { status: Not(WORKSPACE_STATUS.DELETING) },
      relations: { cluster: true, owner: true },
      order: { createdAt: 'ASC' },
    });
    return rows.map((w) => ({
      id: w.id,
      name: w.name,
      owner: w.owner?.email ?? null,
      cluster: { id: w.clusterId, name: w.cluster?.name ?? '' },
      size: w.size,
      status: w.status,
      statusSince: w.statusSince,
      blocked: !!w.blockedAt,
      sizeHeld: w.sizeHeld,
    }));
  }

  /** Stronger than its owner and its jobs: it stays off until it is allowed again. */
  async block(id: string, blocked: boolean): Promise<void> {
    const { affected } = await this.workspaces.update(
      { id },
      { blockedAt: blocked ? new Date() : null },
    );
    if (!affected) throw new NotFoundException('There is no such Workspace');
    if (blocked) {
      await this.lifecycle.stop(id, WORKSPACE_REASON.BLOCKED);
    } else {
      await this.workspaces.update(
        { id, reason: WORKSPACE_REASON.BLOCKED },
        { reason: null },
      );
    }
  }

  async owned(
    owner: Pick<AuthenticatedUser, 'userId'>,
    id: string,
  ): Promise<WorkspaceEntity> {
    const workspace = await this.workspaces.findOne({
      where: { id, ownerUserId: owner.userId },
      relations: { cluster: true },
    });
    if (!workspace) throw new NotFoundException('There is no such Workspace');
    return workspace;
  }

  /** One of their own that is on. */
  async on(owner: AuthenticatedUser, id: string): Promise<WorkspaceEntity> {
    const workspace = await this.owned(owner, id);
    if (workspace.status !== WORKSPACE_STATUS.RUNNING) {
      throw refused(WORKSPACE_CODE.NOT_ON, `${workspace.name} is off.`);
    }
    return workspace;
  }

  private async assertMayUse(user: AuthenticatedUser): Promise<void> {
    if (await this.owners.mayUse(user)) return;
    throw new ForbiddenException(
      'A Workspace runs programs of your choice, so it needs the right to create applications.',
    );
  }

  private async assertProjects(
    owner: AuthenticatedUser,
    ids: string[],
  ): Promise<void> {
    for (const id of ids) {
      if (
        await this.access.canInWholeProject(owner, IAM_PERMISSION.APP_READ, id)
      ) {
        continue;
      }
      throw new BadRequestException({
        statusCode: 400,
        code: WORKSPACE_CODE.OUT_OF_REACH,
        message:
          'One of these projects does not exist, or you may not see everything in it.',
      });
    }
  }

  private async link(workspaceId: string, projectIds: string[]): Promise<void> {
    if (!projectIds.length) return;
    await this.links.insert(
      projectIds.map((projectId) => ({ workspaceId, projectId })),
    );
  }

  private usableClusters(): Promise<ClusterEntity[]> {
    return this.clusters.find({
      where: {
        status: ClusterStatus.READY,
        kubeconfigEncrypted: Not(IsNull()),
      },
      order: { createdAt: 'ASC' },
    });
  }

  /** One of its own on every server, so its processes are counted apart. */
  private async assertNotTooMany(
    m: EntityManager,
    owner: AuthenticatedUser,
    max: number,
  ): Promise<void> {
    const count = await m.countBy(WorkspaceEntity, {
      ownerUserId: owner.userId,
    });
    if (count < max) return;
    throw refused(
      WORKSPACE_CODE.TOO_MANY,
      `You have ${count} ${count === 1 ? 'Workspace' : 'Workspaces'}, which is as many as one person can have here. Delete one first.`,
    );
  }

  private async freeUid(m: EntityManager, clusterId: string): Promise<number> {
    const taken = new Set(
      (
        await m.find(WorkspaceEntity, {
          where: { clusterId },
          select: { id: true, uid: true },
        })
      ).map((w) => w.uid),
    );
    let uid: number;
    do uid = randomInt(FIRST_UID, LAST_UID);
    while (taken.has(uid));
    return uid;
  }

  private async show(workspace: WorkspaceEntity): Promise<WorkspaceDto> {
    const [linked, next, uses, booked] = await Promise.all([
      this.links.findBy({ workspaceId: workspace.id }),
      this.jobs.findOne({
        where: {
          workspaceId: workspace.id,
          enabled: true,
          nextAt: Not(IsNull()),
        },
        order: { nextAt: 'ASC' },
      }),
      this.lifecycle.countUses(workspace.id),
      this.lifecycle.waitingFor(workspace.id),
    ]);
    const dueAt = booked ?? next?.nextAt ?? null;
    const projects = linked.length
      ? await this.projects.findBy({ id: In(linked.map((l) => l.projectId)) })
      : [];
    const running = workspace.status === WORKSPACE_STATUS.RUNNING;
    const quiet =
      running &&
      !workspace.keepOn &&
      !uses.total &&
      !workspace.activity?.busy.length;
    const jobsPaused = !!workspace.jobsPausedAt;
    return {
      id: workspace.id,
      name: workspace.name,
      status: workspace.status,
      reason: workspace.reason,
      statusSince: workspace.statusSince,
      cluster: { id: workspace.clusterId, name: workspace.cluster?.name ?? '' },
      projects: projects.map(({ id, name }) => ({ id, name })),
      size: workspace.size,
      filesGb: workspace.filesGb,
      idleMinutes: workspace.idleMinutes,
      keepOn: workspace.keepOn,
      running: running ? namedRunning(workspace.activity?.busy ?? []) : [],
      terminals: running ? (workspace.activity?.terminals ?? []) : [],
      chats: running
        ? (workspace.activity?.chats ?? []).map(({ id, agent, state }) => ({
            id,
            agent,
            state,
          }))
        : [],
      offAt: quiet
        ? new Date(
            workspace.lastUsedAt.getTime() + workspace.idleMinutes * 60_000,
          )
        : null,
      nextOnAt:
        !running && !jobsPaused && !workspace.blockedAt && dueAt
          ? new Date(dueAt.getTime() - prepareMs(workspace.startSeconds))
          : null,
      jobsPaused,
      blocked: !!workspace.blockedAt,
      backupDestinationId: workspace.backupDestinationId,
      lastBackupAt: workspace.lastBackupAt,
      lastBackupError: workspace.lastBackupError,
      createdAt: workspace.createdAt,
    };
  }
}

function rolesOf(user: AuthenticatedUser): WorkspaceEntity['ownerRoles'] {
  return (user.roles ?? {}) as WorkspaceEntity['ownerRoles'];
}
