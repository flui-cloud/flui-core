import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import { noteDataAccess } from '../../audit/audit-request';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { keyIdOf } from '../../auth/utils/actor.util';
import { LAST_BACKUP_DAYS } from '../../backups/utils/last-backup.util';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import {
  RetryStackInstanceDto,
  UpdateStackInstanceDto,
  vouchesForData,
} from '../dto/stack-instance-request.dto';
import {
  lastBackupClause,
  RemoveStackInstanceDto,
  saysLastBackup,
} from '../dto/stack-last-backup.dto';
import {
  StackInstanceDetailDto,
  StackInstanceDto,
  StackInstanceRemovalPreviewDto,
} from '../dto/stack-instance-response.dto';
import {
  AS_IT_IS,
  instanceDataClause,
  PlanRecreateWithDataDto,
  RealDataPlanDto,
  RecreateWithDataDto,
} from '../dto/stack-real-data.dto';
import { StackInstanceRequestsService } from '../services/stack-instance-requests.service';
import {
  abandonInstanceRisks,
  changeInstanceRisks,
  emptyInstanceRisks,
  removeInstanceRisks,
  replaceDataRisks,
  restoreInstanceRisks,
  retryInstanceRisks,
  sleepRisks,
  wakeRisks,
} from '../dto/stack-risks';

const DATA_VOUCHED = {
  asks: vouchesForData,
  consequence:
    'Flui takes it that a person looked at the data of this instance and found it good, and starts on it what was stopped to protect it.',
};

/** One temporary instance, which outlives the stack it came from until it is gone. */
@ApiTags('Stacks')
@ApiBearerAuth()
@ApiParam({ name: 'projectId', format: 'uuid' })
@ApiParam({ name: 'instanceId', format: 'uuid' })
@ApiResponse({ status: 404, description: 'No such instance in this project' })
@Controller('projects/:projectId/stack-instances/:instanceId')
export class StackInstanceController {
  constructor(private readonly instances: StackInstanceRequestsService) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'One temporary instance, with its components and how far it is',
  })
  @ApiResponse({ status: 200, type: StackInstanceDetailDto })
  get(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<StackInstanceDetailDto> {
    return noted(req, this.instances.get(userOf(req), projectId, id));
  }

  @Patch()
  @RequirePermission(IAM_PERMISSION.APP_DEPLOY)
  @ActionCycle({
    action: 'PATCH /projects/:projectId/stack-instances/:instanceId',
    risks: changeInstanceRisks,
    outcome: { watch: 'instance-ready' },
    bind: ['projectId', 'instanceId'],
    sentence:
      'change the versions or the end of temporary instance {instanceId}',
    consequence:
      'Its components are released again at the versions given, on the data it has or on that of the new backup if one is named, or its end moves to the new date, when it is deleted with its data. With `saveData` it stops while its data is saved, in the place of an earlier save. The stack it came from does not change.',
    everyTime: DATA_VOUCHED,
  })
  @ApiOperation({
    summary: 'Change the versions of a temporary instance, or its end',
    description:
      'One of the two at a time. Components not named keep their version, and the data stays. With `saveData` everything on its volumes is saved first.',
  })
  @ApiResponse({ status: 200, type: StackInstanceDetailDto })
  @ApiResponse({
    status: 409,
    description:
      'A version is not built, the end is past the limit, its data needs a check, cannot be saved or was being replaced when it stopped, or it is being removed',
  })
  update(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStackInstanceDto,
    @Req() req: Request,
  ): Promise<StackInstanceDetailDto> {
    return noted(req, this.instances.update(userOf(req), projectId, id, dto));
  }

  @Post('retry')
  @RequirePermission(IAM_PERMISSION.APP_DEPLOY)
  @ActionCycle({
    action: 'POST /projects/:projectId/stack-instances/:instanceId/retry',
    risks: retryInstanceRisks,
    outcome: { watch: 'instance-ready' },
    bind: ['projectId', 'instanceId'],
    sentence: 'try again to prepare temporary instance {instanceId}',
    consequence:
      'What stopped is started again, on the data the instance has now or on that of the new backup if one is named.',
    everyTime: DATA_VOUCHED,
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Try again to prepare a temporary instance that stopped',
    description:
      'For one that failed, or that needs a check of its data: the second only with `dataChecked`.',
  })
  @ApiBody({ type: RetryStackInstanceDto, required: false })
  @ApiResponse({ status: 200, type: StackInstanceDetailDto })
  @ApiResponse({
    status: 409,
    description:
      'It did not stop, its data needs a check, or there is no room for it now',
  })
  retry(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Body() dto?: RetryStackInstanceDto,
  ): Promise<StackInstanceDetailDto> {
    return noted(
      req,
      this.instances.retry(userOf(req), projectId, id, dto?.dataChecked),
    );
  }

  @Post('data/recreate')
  @RequirePermission(IAM_PERMISSION.APP_DEPLOY)
  @ActionCycle({
    action:
      'POST /projects/:projectId/stack-instances/:instanceId/data/recreate',
    risks: emptyInstanceRisks,
    outcome: { watch: 'instance-ready' },
    bind: ['projectId', 'instanceId'],
    sentence:
      'make the data of temporary instance {instanceId} again from nothing',
    consequence:
      'Everything written in its databases and volumes since it was made goes. It starts empty, and the steps flui.yaml has for new data run again. The stack it came from does not change.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Make the data of a temporary instance again from nothing',
    description:
      'For one that is ready or stopped. What `saveData` kept stays. When it stops before anything was thrown away, the request is over and the data is as it was: `retry` starts all of it again.',
  })
  @ApiResponse({ status: 200, type: StackInstanceDetailDto })
  @ApiResponse({
    status: 409,
    description:
      'It is being prepared or removed, or there is no room for it now',
  })
  recreateData(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<StackInstanceDetailDto> {
    return noted(req, this.instances.recreateData(userOf(req), projectId, id));
  }

  @Post('data/restore')
  @RequirePermission(IAM_PERMISSION.APP_DEPLOY)
  @ActionCycle({
    action:
      'POST /projects/:projectId/stack-instances/:instanceId/data/restore',
    risks: restoreInstanceRisks,
    outcome: { watch: 'instance-ready' },
    bind: ['projectId', 'instanceId'],
    sentence: 'put back the saved data of temporary instance {instanceId}',
    consequence:
      'Everything written in its databases and volumes since they were saved goes, and its components return to the versions that ran then. The stack it came from does not change.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Put back all the data saved before an update',
    description:
      'Every volume as it was, with the versions that ran on them. Only what an update with `saveData` kept. When it stops before anything was replaced, the request is over and the data is as it was: `retry` starts all of it again.',
  })
  @ApiResponse({ status: 200, type: StackInstanceDetailDto })
  @ApiResponse({
    status: 409,
    description:
      'Nothing is saved, it is being prepared or removed, or there is no room for it now',
  })
  restoreSavedData(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<StackInstanceDetailDto> {
    return noted(
      req,
      this.instances.restoreSavedData(userOf(req), projectId, id),
    );
  }

  @Post('sleep')
  @RequirePermission(IAM_PERMISSION.APP_DEPLOY)
  @ActionCycle({
    action: 'POST /projects/:projectId/stack-instances/:instanceId/sleep',
    risks: sleepRisks,
    outcome: 'returned',
    bind: ['projectId', 'instanceId'],
    sentence: 'put temporary instance {instanceId} to sleep',
    consequence:
      'All its applications and databases stop until somebody who may open it visits one of its addresses, or it is woken. Its data and addresses stay, and it still goes away at its end.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Put a temporary instance to sleep',
    description:
      'Its applications stop and use no CPU or memory; its data, its addresses and its end stay. It still counts in how many there may be. Answers at once. Asked twice it sleeps once.',
  })
  @ApiResponse({ status: 200, type: StackInstanceDetailDto })
  @ApiResponse({
    status: 409,
    description:
      'It is not ready, one of its applications is being released, or it is being removed',
  })
  sleep(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<StackInstanceDetailDto> {
    return this.instances.sleep(userOf(req), projectId, id);
  }

  @Post('wake')
  @RequirePermission(IAM_PERMISSION.APP_DEPLOY)
  @ActionCycle({
    action: 'POST /projects/:projectId/stack-instances/:instanceId/wake',
    risks: wakeRisks,
    outcome: { watch: 'instance-ready' },
    bind: ['projectId', 'instanceId'],
    sentence: 'wake temporary instance {instanceId}',
    consequence:
      'Its applications and databases start again on the data they had, and use the CPU and memory of the cluster. If there is no room a server may be added, where the cluster adds them by itself.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Wake a temporary instance that sleeps',
    description:
      'Answers at once; it is `preparing` until everything that ran before runs again. On one that does not sleep it changes nothing. Without room it stays asleep, and says why.',
  })
  @ApiResponse({ status: 200, type: StackInstanceDetailDto })
  @ApiResponse({
    status: 409,
    description: 'There is no room for it now, or it is being removed',
  })
  wake(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<StackInstanceDetailDto> {
    return this.instances.wake(userOf(req), projectId, id);
  }

  @Post('recreate-from-production/plan')
  @RequirePermission(IAM_PERMISSION.DATA_COPY)
  @ActionCycle({
    action:
      'POST /projects/:projectId/stack-instances/:instanceId/recreate-from-production/plan',
    outcome: 'returned',
    bind: ['projectId', 'instanceId'],
    sentence:
      'see what copying real data into temporary instance {instanceId} would be',
    dryRun: () => true,
    consequence:
      'The databases of the original are asked how big they are. Nothing is copied and nothing changes.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'What copying the data of the original into it would be',
    description:
      'The databases that would be copied and the room they need, which steps are declared as anonymizing the data, and why it cannot be copied.',
  })
  @ApiBody({ type: PlanRecreateWithDataDto, required: false })
  @ApiResponse({ status: 200, type: RealDataPlanDto })
  async planDataAgain(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Body() dto?: PlanRecreateWithDataDto,
  ): Promise<RealDataPlanDto> {
    noteDataAccess(req);
    return this.instances.planDataAgain(userOf(req), projectId, id, dto);
  }

  @Post('recreate-from-production')
  @RequirePermission(IAM_PERMISSION.DATA_COPY)
  @ActionCycle({
    action:
      'POST /projects/:projectId/stack-instances/:instanceId/recreate-from-production',
    risks: replaceDataRisks,
    outcome: { watch: 'instance-ready' },
    bind: ['projectId', 'instanceId'],
    sentence:
      'replace the data of temporary instance {instanceId} with the real data of its stack',
    clause: instanceDataClause,
    consequence:
      'Everything written in its databases and volumes since it was made goes. What people wrote in the databases of the original is copied in its place, where whoever may use the instance can read it. Nothing is written in the original.',
    everyTime: AS_IT_IS,
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Make its data again from that of the original',
    description:
      'For one that is ready or stopped. Its addresses are closed and all of it stops first. The rest goes as for a new instance with the data of the original, and it never reaches the internet nor what the stack shares again.',
  })
  @ApiResponse({ status: 200, type: StackInstanceDetailDto })
  @ApiResponse({
    status: 403,
    description: 'The caller may not read or copy the data of the original',
  })
  @ApiResponse({
    status: 409,
    description:
      'The data cannot be copied as it is, no step is declared as anonymizing a database and nobody confirmed it, or it is being prepared or removed',
  })
  recreateWithData(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Body() dto: RecreateWithDataDto,
    @Req() req: Request,
  ): Promise<StackInstanceDetailDto> {
    noteDataAccess(req);
    return this.instances.recreateWithData(
      userOf(req),
      projectId,
      id,
      dto,
      keyIdOf(req),
    );
  }

  @Get('removal-preview')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'What removing a temporary instance takes away',
    description:
      'The applications, databases and data that go with it, and what a last backup would keep of them.',
  })
  @ApiResponse({ status: 200, type: StackInstanceRemovalPreviewDto })
  removalPreview(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<StackInstanceRemovalPreviewDto> {
    return this.instances.removalPreview(
      userOf(req),
      projectId,
      id,
      keyIdOf(req),
    );
  }

  @Delete()
  @RequirePermission(IAM_PERMISSION.APP_DELETE)
  @ActionCycle({
    action: 'DELETE /projects/:projectId/stack-instances/:instanceId',
    risks: removeInstanceRisks,
    outcome: { watch: 'instances-gone' },
    bind: ['projectId', 'instanceId'],
    sentence: 'remove temporary instance {instanceId}',
    consequence:
      'Everything in it goes, what was written to its databases since it was made included. The stack it came from does not change.',
    clause: lastBackupClause,
    everyTime: {
      asks: saysLastBackup,
      consequence: `Everything in it goes, what was written to its databases since it was made included. With a last backup, nothing goes until its PostgreSQL and MariaDB databases are stored; files, volumes and other databases are not kept. The backup outlives the instance and is deleted after ${LAST_BACKUP_DAYS} days. What a temporary instance wrote in it runs, with full rights, in the new database somebody restores it in.`,
    },
  })
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Remove a temporary instance',
    description:
      'Answers at once; the removal goes on until everything of it is confirmed gone. Asked twice it is one removal. With `lastBackup: true` its databases are backed up first, which also asks for the permission to back up the original ones; nothing is removed until that is done, and `lastBackup` of the instance says how far it is.',
  })
  @ApiBody({ type: RemoveStackInstanceDto, required: false })
  @ApiResponse({ status: 202, type: StackInstanceDto })
  @ApiResponse({
    status: 409,
    description:
      'LAST_BACKUP_NOT_POSSIBLE: a last backup was asked for and cannot be made, with the reason. Nothing is removed',
  })
  remove(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Body() dto?: RemoveStackInstanceDto,
  ): Promise<StackInstanceDto> {
    return this.instances.remove(userOf(req), projectId, id, {
      lastBackup: dto?.lastBackup,
      keyId: keyIdOf(req),
    });
  }

  @Post('abandon')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ActionCycle({
    action: 'POST /projects/:projectId/stack-instances/:instanceId/abandon',
    risks: abandonInstanceRisks,
    outcome: 'returned',
    bind: ['projectId', 'instanceId'],
    sentence: 'stop waiting for the removal of temporary instance {instanceId}',
    consequence:
      'What could not be removed stays where it is and keeps using the cluster, and the instance no longer counts in the limits. Somebody has to remove what is left by hand.',
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Give up a removal that is blocked',
    description:
      'Only an administrator, and only while the removal is blocked. What is left stays listed.',
  })
  @ApiResponse({ status: 200, type: StackInstanceDto })
  @ApiResponse({ status: 409, description: 'The removal is not blocked' })
  abandon(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<StackInstanceDto> {
    return this.instances.abandon(userOf(req), projectId, id);
  }
}

/** What a step printed is a read of data, recorded as one of the logs is. */
async function noted(
  req: Request,
  answer: Promise<StackInstanceDetailDto>,
): Promise<StackInstanceDetailDto> {
  const detail = await answer;
  if (detail.data.steps.some((s) => s.log)) noteDataAccess(req);
  return detail;
}

const userOf = (req: Request): AuthenticatedUser =>
  req.user as AuthenticatedUser;
