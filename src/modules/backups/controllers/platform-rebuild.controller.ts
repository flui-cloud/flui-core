import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { PlatformRebuildService } from '../services/platform-rebuild.service';
import { ReportRebuildStepDto } from '../dto/report-rebuild-step.dto';

@ApiTags('Backups')
@ApiBearerAuth()
@Controller('backups/platform/rebuild')
@RequireSection('backup')
export class PlatformRebuildController {
  constructor(private readonly rebuild: PlatformRebuildService) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'The rebuild this installation came from',
    description:
      'When this installation was made from the platform backup of a lost one, every step of that rebuild: done or not, who takes it, the next one and the last error. The steps before `apply` were taken on the computer that ran the rebuild and count as done. `rebuild` is null when this installation was never rebuilt.',
  })
  async current() {
    return { rebuild: await this.rebuild.current() };
  }

  @Post(':operationId/steps/:step')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Record a step of the rebuild',
    description:
      'Records a step from `apply` onwards (apply, login, zones, plan, rebuild, verify, close) as done, or, with `error`, as failed. Recording `close` completes the rebuild.',
  })
  report(
    @Param('operationId', ParseUUIDPipe) operationId: string,
    @Param('step') step: string,
    @Body() body: ReportRebuildStepDto,
  ) {
    return this.rebuild.report(operationId, step, body?.error ?? null);
  }
}
