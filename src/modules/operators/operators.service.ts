import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { In, IsNull, Repository } from 'typeorm';
import { WithdrawRequestsService } from '../action-cycle/commands/withdraw-requests.service';
import { toRequestDto } from '../action-cycle/dto/action-request.dto';
import { ActionProposalEntity } from '../action-cycle/entities/action-proposal.entity';
import { AgentCommandEntity } from '../action-cycle/entities/agent-command.entity';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { ApiKeyEntity } from '../auth/entities/api-key.entity';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { ApiKeyService } from '../auth/services/api-key.service';
import { hasApplicationLimits } from '../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { InferenceUsageService } from '../inference/services/inference-usage.service';
import { ProjectEntity } from '../projects/entities/project.entity';
import {
  CreateOperatorDto,
  NamedDto,
  OperatorDto,
  OperatorOptionsDto,
  OperatorRunDto,
  OperatorRunsQueryDto,
  RunOperatorDto,
  UpdateOperatorDto,
} from './dto/operator.dto';
import { OperatorRunEntity } from './entities/operator-run.entity';
import { OperatorEntity } from './entities/operator.entity';
import { OperatorControlService } from './operator-control.service';
import { OperatorQueueService } from './operator-queue.service';
import { MCP_SCOPE } from '../mcp/constants/mcp-scopes';
import { OPERATOR_ACTIONS, scopesFor } from './operator-tools';
import {
  DAY_MS,
  LIMIT_BOUNDS,
  OPERATORS_PER_PERSON,
  OperatorLimits,
  RUN_STATUS,
  SUSPENDED_BY,
  Watch,
  shownTrigger,
  usageSurface,
} from './operators.core';

export const OPERATOR_CODE = {
  NO_REACH: 'OPERATOR_NEEDS_SOMETHING_TO_LOOK_AFTER',
  OUT_OF_REACH: 'OPERATOR_CANNOT_REACH',
  TOO_MANY: 'TOO_MANY_OPERATORS',
  SUSPENDED: 'OPERATOR_SUSPENDED',
} as const;

const WATCH_LABELS: Record<Watch, string> = {
  crash: 'An application stops',
  alert: 'An alert starts',
};

/** Never an empty list, which would be a key without limits. */
function scopesKept(
  actions: readonly string[],
  before?: string[] | null,
): string[] {
  const wanted = scopesFor(actions);
  if (!before?.length) return wanted;
  const kept = wanted.filter((scope) => before.includes(scope));
  return kept.length ? kept : [MCP_SCOPE.ONBOARDING_READ];
}

interface Reach {
  applicationIds: string[];
  projectIds: string[];
}

/** What a person does with the Operators they made. Nobody sees or touches those of others. */
@Injectable()
export class OperatorsService {
  constructor(
    @InjectRepository(OperatorEntity)
    private readonly operators: Repository<OperatorEntity>,
    @InjectRepository(OperatorRunEntity)
    private readonly runs: Repository<OperatorRunEntity>,
    @InjectRepository(ApiKeyEntity)
    private readonly keyRows: Repository<ApiKeyEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(ProjectEntity)
    private readonly projects: Repository<ProjectEntity>,
    @InjectRepository(ActionProposalEntity)
    private readonly requests: Repository<ActionProposalEntity>,
    @InjectRepository(AgentCommandEntity)
    private readonly commands: Repository<AgentCommandEntity>,
    private readonly keys: ApiKeyService,
    private readonly access: ApplicationAccessService,
    private readonly usage: InferenceUsageService,
    private readonly control: OperatorControlService,
    private readonly withdrawals: WithdrawRequestsService,
    private readonly queue: OperatorQueueService,
  ) {}

  options(): OperatorOptionsDto {
    return {
      watches: Object.entries(WATCH_LABELS).map(([name, label]) => ({
        name,
        label,
      })),
      actions: OPERATOR_ACTIONS.map(({ name, label }) => ({ name, label })),
      limits: Object.entries(LIMIT_BOUNDS).map(([name, bound]) => ({
        name,
        ...bound,
      })),
      max: OPERATORS_PER_PERSON,
    };
  }

  async list(user: AuthenticatedUser): Promise<OperatorDto[]> {
    const mine = await this.operators.find({
      where: { ownerUserId: user.userId },
      order: { createdAt: 'ASC' },
    });
    const shown = await Promise.all(mine.map((o) => this.show(user, o)));
    // A credential kept to some applications is not told about the others.
    return hasApplicationLimits(user)
      ? shown.filter((o) => o.applications.length || o.projects.length)
      : shown;
  }

  async create(
    owner: AuthenticatedUser,
    dto: CreateOperatorDto,
  ): Promise<OperatorDto> {
    const reach = reachOf(dto);
    const actions = dto.actions ?? [];
    await this.assertReach(owner, reach, actions);
    const count = await this.operators.count({
      where: { ownerUserId: owner.userId },
    });
    if (count >= OPERATORS_PER_PERSON) {
      throw new ConflictException({
        statusCode: 409,
        code: OPERATOR_CODE.TOO_MANY,
        message: `You have ${count} Operators, which is as many as one person can have. Delete one first.`,
      });
    }
    const key = await this.mint(dto.name, owner.userId, reach, actions);
    const operator = await this.operators
      .save(
        this.operators.create({
          ownerUserId: owner.userId,
          keyId: key.id,
          name: dto.name,
          watches: dto.watches ?? [],
          actions,
          instructions: dto.instructions || null,
          connectionId: dto.connectionId ?? null,
          provider: dto.provider ?? null,
          model: dto.model || null,
          ...limitsFrom(dto.limits),
        }),
      )
      .catch(async (error) => {
        await this.keys.revokeById(key.id, owner.userId);
        throw error;
      });
    return this.show(owner, operator);
  }

  async update(
    owner: AuthenticatedUser,
    id: string,
    dto: UpdateOperatorDto,
  ): Promise<OperatorDto> {
    const operator = await this.owned(owner, id);
    const key = await this.keys.findById(operator.keyId);
    const reach = {
      applicationIds: dto.applicationIds ?? key?.applicationIds ?? [],
      projectIds: dto.projectIds ?? key?.projectIds ?? [],
    };
    const actions = dto.actions ?? operator.actions;
    const powersChange =
      !sameSet(reach.applicationIds, key?.applicationIds) ||
      !sameSet(reach.projectIds, key?.projectIds) ||
      !sameSet(actions, operator.actions);
    if (powersChange) {
      await this.assertReach(owner, reach, actions);
      await this.keyRows.update(
        { id: operator.keyId },
        {
          applicationIds: orNull(reach.applicationIds),
          projectIds: orNull(reach.projectIds),
          scopes: scopesFor(actions),
        },
      );
      await this.withdrawals.withdraw(operator.ownerUserId, operator.keyId);
    }
    if (dto.name) {
      await this.keyRows.update({ id: operator.keyId }, { name: dto.name });
    }
    const patch = {
      ...given(dto, ['name', 'watches', 'actions']),
      ...nullable(dto, ['instructions', 'connectionId', 'provider', 'model']),
      ...given(dto.limits ?? {}, [
        'runsPerDay',
        'tokensPerDay',
        'triesPerProblem',
        'pauseMinutes',
      ]),
    };
    if (Object.keys(patch).length) {
      await this.operators.update({ id: operator.id }, patch);
    }
    return this.show(owner, await this.owned(owner, id));
  }

  async remove(owner: AuthenticatedUser, id: string): Promise<void> {
    const operator = await this.owned(owner, id);
    await this.control.suspend(operator, SUSPENDED_BY.PERSON);
    await this.keys.revokeById(operator.keyId, owner.userId);
    await this.operators.delete({ id: operator.id });
  }

  async suspend(owner: AuthenticatedUser, id: string): Promise<OperatorDto> {
    const operator = await this.owned(owner, id);
    await this.control.suspend(operator, SUSPENDED_BY.PERSON);
    return this.show(owner, await this.owned(owner, id));
  }

  /** What it may reach is asked again: its owner may have lost access meanwhile. */
  async resume(owner: AuthenticatedUser, id: string): Promise<OperatorDto> {
    const operator = await this.owned(owner, id);
    if (!operator.suspendedAt) return this.show(owner, operator);
    const key = await this.keys.findById(operator.keyId);
    const reach = {
      applicationIds: key?.applicationIds ?? [],
      projectIds: key?.projectIds ?? [],
    };
    await this.assertReach(owner, reach, operator.actions);
    if (!key || key.revoked) {
      const fresh = await this.mint(
        operator.name,
        owner.userId,
        reach,
        operator.actions,
        key,
      );
      operator.keyId = fresh.id;
      await this.operators.update({ id: operator.id }, { keyId: fresh.id });
    }
    await this.control.resume(operator);
    return this.show(owner, await this.owned(owner, id));
  }

  /** Every application it looks after now, those of its projects included. */
  async applicationsOf(
    user: AuthenticatedUser,
    id: string,
  ): Promise<NamedDto[]> {
    const { keyId } = await this.owned(user, id);
    const key = await this.keys.findById(keyId);
    const where = [
      ...(key?.applicationIds?.length ? [{ id: In(key.applicationIds) }] : []),
      ...(key?.projectIds?.length ? [{ projectId: In(key.projectIds) }] : []),
    ].map((covered) => ({ ...covered, deletedAt: IsNull() }));
    if (!where.length) return [];
    const rows = await this.applications.find({
      where,
      order: { name: 'ASC' },
    });
    return (await this.access.filterReadable(user, rows)).map(named);
  }

  /** Asked by its owner. Asked twice while the first waits, it is the same run. */
  async run(
    owner: AuthenticatedUser,
    id: string,
    dto: RunOperatorDto,
  ): Promise<OperatorRunDto> {
    const operator = await this.owned(owner, id);
    if (operator.suspendedAt) {
      throw new ConflictException({
        statusCode: 409,
        code: OPERATOR_CODE.SUSPENDED,
        message: `${operator.name} is suspended. Resume it first.`,
      });
    }
    const application = await this.applications.findOne({
      where: { id: dto.applicationId, deletedAt: IsNull() },
    });
    const key = await this.keys.findById(operator.keyId);
    const covered =
      !!application &&
      !!key &&
      (key.applicationIds?.includes(application.id) ||
        (!!application.projectId &&
          !!key.projectIds?.includes(application.projectId))) &&
      (await this.access.can(owner, IAM_PERMISSION.APP_READ, application));
    if (!covered) {
      throw new NotFoundException(
        `${operator.name} does not look after this application.`,
      );
    }
    const problemKey = `person:${application.id}`;
    const open = await this.runs.findOne({
      where: {
        operatorId: operator.id,
        problemKey,
        status: In([RUN_STATUS.QUEUED, RUN_STATUS.RUNNING]),
      },
    });
    const run =
      open ??
      (await this.runs.save(
        this.runs.create({
          operatorId: operator.id,
          ownerUserId: owner.userId,
          applicationId: application.id,
          eventKey: `person:${randomUUID()}`,
          problemKey,
          trigger: {
            kind: 'person',
            title: dto.question || 'Look at how it is doing',
            at: new Date().toISOString(),
          },
        }),
      ));
    if (!open) this.queue.wake();
    return this.runOf(owner, run.id);
  }

  async listRuns(
    user: AuthenticatedUser,
    query: OperatorRunsQueryDto,
  ): Promise<OperatorRunDto[]> {
    const rows = await this.runs.find({
      where: {
        ownerUserId: user.userId,
        ...(query.operatorId ? { operatorId: query.operatorId } : {}),
        ...(query.applicationId ? { applicationId: query.applicationId } : {}),
      },
      relations: { operator: true, application: true },
      order: { createdAt: 'DESC' },
      take: query.limit ?? 30,
    });
    return this.showRuns(user, rows);
  }

  async runOf(user: AuthenticatedUser, id: string): Promise<OperatorRunDto> {
    const row = await this.runs.findOne({
      where: { id, ownerUserId: user.userId },
      relations: { operator: true, application: true },
    });
    const [shown] = row ? await this.showRuns(user, [row]) : [];
    if (!shown) throw new NotFoundException('There is no such run');
    return shown;
  }

  private async owned(
    owner: AuthenticatedUser,
    id: string,
  ): Promise<OperatorEntity> {
    const operator = await this.operators.findOne({
      where: { id, ownerUserId: owner.userId },
    });
    if (!operator) throw new NotFoundException('There is no such Operator');
    return operator;
  }

  /** A key with nothing listed reaches everything, so an Operator never has one. */
  private async assertReach(
    owner: AuthenticatedUser,
    { applicationIds, projectIds }: Reach,
    actions: readonly string[],
  ): Promise<void> {
    if (!applicationIds.length && !projectIds.length) {
      throw new BadRequestException({
        statusCode: 400,
        code: OPERATOR_CODE.NO_REACH,
        message: 'Choose at least one application or project to look after.',
      });
    }
    const needed = actions.length
      ? [IAM_PERMISSION.APP_READ, IAM_PERMISSION.APP_WRITE]
      : [IAM_PERMISSION.APP_READ];
    const found = applicationIds.length
      ? await this.applications.findBy({
          id: In(applicationIds),
          deletedAt: IsNull(),
        })
      : [];
    for (const id of applicationIds) {
      const application = found.find((a) => a.id === id);
      for (const permission of needed) {
        if (
          !application ||
          !(await this.access.can(owner, permission, application))
        ) {
          throw outOfReach(
            application && permission !== IAM_PERMISSION.APP_READ
              ? `You may look at ${application.name} but not change it, so an Operator of yours cannot either. Leave out what it may ask for, or the application.`
              : 'One of these applications does not exist, or you may not see it.',
          );
        }
      }
    }
    for (const id of projectIds) {
      for (const permission of needed) {
        if (await this.access.canInWholeProject(owner, permission, id))
          continue;
        throw outOfReach(
          permission === IAM_PERMISSION.APP_READ
            ? 'One of these projects does not exist, or you may not see everything in it. Choose its applications one by one instead.'
            : 'You may look at one of these projects but not change it, so an Operator of yours cannot either. Leave out what it may ask for, or the project.',
        );
      }
    }
  }

  private async mint(
    name: string,
    userId: string,
    reach: Reach,
    actions: readonly string[],
    before?: ApiKeyEntity | null,
  ): Promise<ApiKeyEntity> {
    const { entity } = await this.keys.generateApiKey(
      name,
      userId,
      before?.expiresAt ?? undefined,
      scopesKept(actions, before?.scopes),
      reach.applicationIds,
      reach.projectIds,
      before?.temporaryInstancesOnly ?? undefined,
    );
    await this.keys.disarm(entity.id);
    return entity;
  }

  private async show(
    user: AuthenticatedUser,
    operator: OperatorEntity,
  ): Promise<OperatorDto> {
    const key = await this.keys.findById(operator.keyId);
    const [applications, projects, runsToday, tokens, last, working] =
      await Promise.all([
        this.readable(user, key?.applicationIds ?? []),
        this.namedProjects(user, key?.projectIds ?? []),
        this.runs
          .createQueryBuilder('r')
          .where('r."operatorId" = :id', { id: operator.id })
          .andWhere(`r."startedAt" > now() - interval '1 day'`)
          .getCount(),
        this.usage.tokensOn(
          usageSurface(operator.id),
          operator.ownerUserId,
          new Date(Date.now() - DAY_MS),
        ),
        this.runs.findOne({
          where: { operatorId: operator.id },
          order: { createdAt: 'DESC' },
          select: { id: true, createdAt: true },
        }),
        this.runs.countBy({
          operatorId: operator.id,
          status: RUN_STATUS.RUNNING,
        }),
      ]);
    return {
      id: operator.id,
      name: operator.name,
      applications,
      projects,
      watches: operator.watches,
      actions: operator.actions,
      instructions: operator.instructions,
      connectionId: operator.connectionId,
      provider: operator.provider,
      model: operator.model,
      limits: {
        runsPerDay: operator.runsPerDay,
        tokensPerDay: operator.tokensPerDay,
        triesPerProblem: operator.triesPerProblem,
        pauseMinutes: operator.pauseMinutes,
      },
      today: { runs: runsToday, tokens },
      working: working > 0,
      suspendedAt: operator.suspendedAt,
      suspendedReason: operator.suspendedReason,
      lastRunAt: last?.createdAt ?? null,
      createdAt: operator.createdAt,
    };
  }

  private async readable(user: AuthenticatedUser, ids: string[]) {
    if (!ids.length) return [];
    const rows = await this.applications.findBy({
      id: In(ids),
      deletedAt: IsNull(),
    });
    return (await this.access.filterReadable(user, rows)).map(named);
  }

  private async namedProjects(user: AuthenticatedUser, ids: string[]) {
    const told = hasApplicationLimits(user)
      ? ids.filter((id) => user.projectIds?.includes(id))
      : ids;
    if (!told.length) return [];
    return (await this.projects.findBy({ id: In(told) })).map(named);
  }

  private async showRuns(
    user: AuthenticatedUser,
    rows: OperatorRunEntity[],
  ): Promise<OperatorRunDto[]> {
    // What a run found is what its owner could read then; without access now, it is not shown.
    const readable = new Set(
      (
        await this.access.filterReadable(
          user,
          rows.map((r) => r.application).filter((a) => !!a),
        )
      ).map((a) => a.id),
    );
    const shown = rows.filter((r) => readable.has(r.applicationId));
    const withData = new Set<string>();
    for (const application of new Map(
      shown.map((r) => [r.applicationId, r.application!]),
    ).values()) {
      if (await this.access.can(user, IAM_PERMISSION.DATA_ACCESS, application))
        withData.add(application.id);
    }
    const requestIds = shown.map((r) => r.requestId).filter((id) => !!id);
    const [requests, commands] = requestIds.length
      ? await Promise.all([
          this.requests.findBy({
            id: In(requestIds),
            ownerUserId: user.userId,
          }),
          this.commands.findBy({ proposalId: In(requestIds) }),
        ])
      : [[], []];
    return shown.map((run) => {
      const request = requests.find((p) => p.id === run.requestId);
      const trigger = shownTrigger(
        run.trigger,
        withData.has(run.applicationId),
      );
      return {
        id: run.id,
        operatorId: run.operatorId,
        operatorName: run.operator?.name ?? '',
        application: named(run.application!),
        trigger: {
          kind: trigger.kind,
          title: trigger.title,
          detail: trigger.detail,
          severity: trigger.severity,
          at: trigger.at,
        },
        status: run.status,
        reason: run.reason,
        looked: run.looked.map(({ label, ok, at }) => ({ label, ok, at })),
        conclusion: run.conclusion,
        request: request
          ? toRequestDto(
              request,
              commands.find((c) => c.proposalId === request.id),
            )
          : undefined,
        tokens: run.tokens,
        createdAt: run.createdAt,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
      };
    });
  }
}

function named(row: { id: string; name: string }) {
  return { id: row.id, name: row.name };
}

function reachOf(dto: CreateOperatorDto): Reach {
  return {
    applicationIds: dto.applicationIds ?? [],
    projectIds: dto.projectIds ?? [],
  };
}

function sameSet(a: readonly string[], b?: readonly string[] | null): boolean {
  const other = new Set(b ?? []);
  return new Set(a).size === other.size && a.every((id) => other.has(id));
}

function orNull(ids: string[]): string[] | null {
  return ids.length ? ids : null;
}

function limitsFrom(limits: Partial<OperatorLimits> = {}): OperatorLimits {
  const pick = (name: keyof OperatorLimits) =>
    limits[name] ?? LIMIT_BOUNDS[name].usual;
  return {
    runsPerDay: pick('runsPerDay'),
    tokensPerDay: pick('tokensPerDay'),
    triesPerProblem: pick('triesPerProblem'),
    pauseMinutes: pick('pauseMinutes'),
  };
}

/** The named fields that were sent with a value. */
function given<T extends object>(from: T, names: (keyof T)[]): Partial<T> {
  return Object.fromEntries(
    names.filter((n) => from[n] != null).map((n) => [n, from[n]]),
  ) as Partial<T>;
}

/** The named fields that were sent, where empty means none. */
function nullable<T extends object>(from: T, names: (keyof T)[]): Partial<T> {
  return Object.fromEntries(
    names.filter((n) => from[n] !== undefined).map((n) => [n, from[n] || null]),
  ) as Partial<T>;
}

function outOfReach(message: string): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    code: OPERATOR_CODE.OUT_OF_REACH,
    message,
  });
}
