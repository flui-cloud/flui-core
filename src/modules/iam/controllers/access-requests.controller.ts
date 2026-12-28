import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { IAM_PERMISSION } from '../constants/iam-permissions';
import { RequirePermission } from '../decorators/require-permission.decorator';
import { RequireSection } from '../decorators/require-section.decorator';
import { principalOf } from '../interfaces/iam.types';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../interfaces/policy-engine.interface';
import { holdsEverywhere } from '../utils/holds-everywhere';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import {
  AccessRequestScope,
  AccessRequestService,
} from '../services/access-request.service';
import {
  CreateAccessRequestDto,
  DecideAccessRequestDto,
} from '../dto/access-request.dto';

/**
 * Asking for data is open to anyone signed in, and answering is for whoever may
 * give grants: the request is the way to get access, not a way around it.
 */
@ApiTags('IAM')
@ApiBearerAuth()
@Controller('iam/access-requests')
export class AccessRequestsController {
  constructor(
    private readonly requests: AccessRequestService,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
  ) {}

  @Post()
  @ApiOperation({
    summary:
      'Ask to reach the data of an application, a project or a cluster for a while',
  })
  create(@Body() body: CreateAccessRequestDto, @Req() req: Request) {
    return this.requests.request(
      {
        scope: scopeOf(body.scope),
        reason: body.reason,
        durationMinutes: body.durationMinutes,
      },
      principalOf(req),
    );
  }

  @Get()
  @ApiOperation({
    summary: 'Every request for whoever may answer them; your own otherwise',
  })
  async list(@Req() req: Request) {
    const principal = principalOf(req);
    const mayAnswer = await holdsEverywhere(
      this.policy,
      principal,
      IAM_PERMISSION.IAM_ASSIGN_ROLE,
    );
    return this.requests.list(principal, mayAnswer);
  }

  @Post(':id/approve')
  @RequireSection('access')
  @RequirePermission(IAM_PERMISSION.IAM_ASSIGN_ROLE)
  @ActionCycle({
    action: 'POST /iam/access-requests/:id/approve',
    bind: ['id'],
    sentence: 'approve access request {id}',
    consequence:
      'Whoever asked reads the data it names until the grant ends on its own.',
    outcome: 'returned',
  })
  @ApiOperation({
    summary: 'Approve: a viewer grant on what was asked, ending on its own',
  })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DecideAccessRequestDto,
    @Req() req: Request,
  ) {
    return this.requests.approve(id, principalOf(req), body);
  }

  @Post(':id/reject')
  @RequireSection('access')
  @RequirePermission(IAM_PERMISSION.IAM_ASSIGN_ROLE)
  @ActionCycle({
    action: 'POST /iam/access-requests/:id/reject',
    bind: ['id'],
    sentence: 'turn down access request {id}',
    consequence: 'Whoever asked is told no, and nothing opens.',
    outcome: 'returned',
  })
  @ApiOperation({ summary: 'Turn a request down' })
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: DecideAccessRequestDto,
    @Req() req: Request,
  ) {
    return this.requests.reject(id, principalOf(req), body.note);
  }

  @Post(':id/withdraw')
  @ApiOperation({ summary: 'Withdraw your own request before it is answered' })
  withdraw(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.requests.withdraw(id, principalOf(req));
  }
}

function scopeOf(scope: CreateAccessRequestDto['scope']): AccessRequestScope {
  if (scope.kind === 'project' && scope.slug) {
    return { kind: 'project', slug: scope.slug };
  }
  if ((scope.kind === 'application' || scope.kind === 'cluster') && scope.id) {
    return { kind: scope.kind, id: scope.id };
  }
  throw new BadRequestException(
    'Name the application or cluster by id, or the project by slug.',
  );
}
