import { Body, Controller, Get, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { QuickSetupService } from '../services/quick-setup.service';
import { QuickSetupDto } from '../dto/quick-setup.dto';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { DataDoor } from '../../iam/decorators/data-door.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { personUserIdOf } from '../utils/person-user-id.util';

@ApiTags('Backups')
@ApiBearerAuth()
@Controller('clusters/:clusterId/backups')
@RequireSection('backup')
export class QuickSetupController {
  constructor(private readonly service: QuickSetupService) {}

  private userId(req: Request): string {
    return personUserIdOf(req);
  }

  @Get('setup-options')
  async options(@Req() req: Request, @Param('clusterId') clusterId: string) {
    return this.service.getSetupOptions(this.userId(req), clusterId);
  }

  @Post('quick-setup')
  @DataDoor()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  async start(
    @Req() req: Request,
    @Param('clusterId') clusterId: string,
    @Body() dto: QuickSetupDto,
  ) {
    return this.service.startQuickSetup(this.userId(req), clusterId, dto);
  }
}
