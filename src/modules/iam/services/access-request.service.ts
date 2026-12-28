import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Not, Repository } from 'typeorm';
import { isUUID } from 'class-validator';
import { AccessRequestEntity } from '../entities/access-request.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { IamService } from './iam.service';
import { GrantNoticeService } from './grant-notice.service';
import { IamPrincipal } from '../interfaces/iam.types';
import { IAM_ROLE } from '../constants/iam-roles';
import {
  maxRequestMinutes,
  pendingMinutes,
} from '../utils/access-request-limits';

export type AccessRequestScope =
  | { kind: 'application'; id: string }
  | { kind: 'project'; slug: string }
  | { kind: 'cluster'; id: string };

const HOUR_MINUTES = 60;

/**
 * Asking for the data of an application, a project or a cluster, for a while,
 * with a reason; and answering. An approval writes a `viewer` grant on exactly
 * what was asked, ending on its own, through the same door every grant goes
 * through, so the same people may give it and the owner hears of it the same way.
 */
@Injectable()
export class AccessRequestService {
  private readonly logger = new Logger(AccessRequestService.name);

  constructor(
    @InjectRepository(AccessRequestEntity)
    private readonly requests: Repository<AccessRequestEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(ProjectEntity)
    private readonly projects: Repository<ProjectEntity>,
    private readonly iam: IamService,
    private readonly notices: GrantNoticeService,
  ) {}

  async request(
    input: {
      scope: AccessRequestScope;
      reason: string;
      durationMinutes: number;
    },
    caller: IamPrincipal,
  ): Promise<AccessRequestEntity> {
    if (!caller.email) {
      throw new BadRequestException('A request names a person by email.');
    }
    const reason = input.reason.trim();
    if (reason.length < 10) {
      throw new BadRequestException(
        'Say why, in a sentence: the owner decides on it.',
      );
    }
    if (
      input.durationMinutes < 15 ||
      input.durationMinutes > maxRequestMinutes()
    ) {
      throw new BadRequestException(
        `Ask for between 15 minutes and ${maxRequestMinutes() / HOUR_MINUTES} hours.`,
      );
    }
    const scope = await this.resolveScope(input.scope);
    const waiting = await this.requests.findOne({
      where: {
        requesterEmail: caller.email,
        scopeLabel: scope.scopeLabel,
        status: 'pending',
      },
    });
    if (waiting) {
      throw new ConflictException(
        'You already asked for this; it is waiting for an answer.',
      );
    }
    const saved = await this.requests.save(
      this.requests.create({
        requesterEmail: caller.email,
        requesterId: caller.userId || null,
        ...scope,
        reason,
        durationMinutes: input.durationMinutes,
        status: 'pending',
      }),
    );
    await this.notices.requested(saved);
    return saved;
  }

  /** Every request for whoever may answer them; one's own for everybody else. */
  list(
    caller: IamPrincipal,
    mayAnswer: boolean,
  ): Promise<AccessRequestEntity[]> {
    return this.requests.find({
      where: mayAnswer ? {} : { requesterEmail: caller.email },
      order: { createdAt: 'DESC' },
      take: 100,
    });
  }

  async approve(
    id: string,
    caller: IamPrincipal,
    options: { durationMinutes?: number; note?: string } = {},
  ): Promise<AccessRequestEntity> {
    const request = await this.pending(id);
    if (request.requesterEmail === caller.email) {
      throw new ForbiddenException('A request is answered by somebody else.');
    }
    const minutes = Math.min(
      options.durationMinutes ?? request.durationMinutes,
      request.durationMinutes,
    );
    const grant = await this.iam.createGrant(
      {
        principalType: 'user',
        principalRef: request.requesterEmail,
        role: IAM_ROLE.VIEWER,
        scopeType: request.scopeType,
        scopeRef: request.scopeRef ?? undefined,
        selector: request.selector ?? undefined,
        expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(),
      } as never,
      caller,
    );
    return this.decide(request, 'approved', caller, options.note, grant.id);
  }

  async reject(
    id: string,
    caller: IamPrincipal,
    note?: string,
  ): Promise<AccessRequestEntity> {
    return this.decide(await this.pending(id), 'rejected', caller, note);
  }

  async withdraw(
    id: string,
    caller: IamPrincipal,
  ): Promise<AccessRequestEntity> {
    const request = await this.pending(id);
    if (request.requesterEmail !== caller.email) {
      throw new ForbiddenException(
        'Only whoever asked can withdraw a request.',
      );
    }
    return this.decide(request, 'withdrawn', caller);
  }

  @Cron(process.env.FLUI_ACCESS_REQUEST_CRON || '*/10 * * * *')
  async lapse(now = new Date()): Promise<void> {
    const before = new Date(now.getTime() - pendingMinutes() * 60_000);
    const result = await this.requests.update(
      { status: 'pending', createdAt: LessThan(before) },
      { status: 'expired', decidedAt: now },
    );
    if (result.affected) {
      this.logger.log(`${result.affected} access request(s) lapsed unanswered`);
    }
  }

  private async pending(id: string): Promise<AccessRequestEntity> {
    const request = await this.requests.findOne({ where: { id } });
    if (!request) throw new NotFoundException('No such request.');
    if (request.status !== 'pending') {
      throw new ConflictException(`The request was already ${request.status}.`);
    }
    return request;
  }

  private async decide(
    request: AccessRequestEntity,
    status: AccessRequestEntity['status'],
    caller: IamPrincipal,
    note?: string,
    grantId?: string,
  ): Promise<AccessRequestEntity> {
    request.status = status;
    request.decidedBy = caller.email || null;
    request.decidedAt = new Date();
    request.decisionNote = note?.trim() || null;
    request.grantId = grantId ?? null;
    const saved = await this.requests.save(request);
    await this.notices.answered(saved);
    return saved;
  }

  private async resolveScope(
    scope: AccessRequestScope,
  ): Promise<
    Pick<
      AccessRequestEntity,
      'scopeType' | 'scopeRef' | 'selector' | 'scopeLabel'
    >
  > {
    if (scope.kind === 'cluster') {
      const cluster = await this.clusters.findOne({
        where: isUUID(scope.id)
          ? { id: scope.id }
          : { name: scope.id, status: Not(ClusterStatus.DELETED) },
      });
      if (!cluster) throw new NotFoundException('No such cluster.');
      return {
        scopeType: 'cluster',
        scopeRef: cluster.id,
        selector: null,
        scopeLabel: `cluster ${cluster.name}`,
      };
    }
    if (scope.kind === 'project') {
      const project = await this.projects.findOne({
        where: { slug: scope.slug },
      });
      if (!project) throw new NotFoundException('No such project.');
      return {
        scopeType: 'selector',
        scopeRef: null,
        selector: { project: project.slug },
        scopeLabel: `project ${project.slug}`,
      };
    }
    const app = await this.applications.findOne({
      where: isUUID(scope.id) ? { id: scope.id } : { slug: scope.id },
    });
    if (!app) throw new NotFoundException('No such application.');
    return {
      scopeType: 'selector',
      scopeRef: null,
      selector: { slugs: [app.slug], clusterId: app.clusterId },
      scopeLabel: `application ${app.slug}`,
    };
  }
}
