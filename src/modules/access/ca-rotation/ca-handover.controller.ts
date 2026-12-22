import { Controller, Get, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { SECTION } from '../../iam/constants/iam-sections';
import { InstallationKeys } from '../../iam/decorators/installation-keys.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { CaHandoverService } from './ca-handover.service';

@ApiTags('SSH CA')
@ApiBearerAuth()
@Controller('access/ca/handover')
@RequireSection(SECTION.INFRASTRUCTURE)
@RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
@InstallationKeys()
export class CaHandoverController {
  constructor(private readonly handovers: CaHandoverService) {}

  @Get('current')
  @ApiOperation({
    summary:
      'The handover of the SSH CA under way after a rebuild, or the last one',
  })
  current() {
    return this.handovers.current();
  }

  @Post()
  @ApiOperation({
    summary:
      "After a rebuild: every node stops trusting the lost installation's SSH CA and trusts this one's, keeping the other keys it trusts",
  })
  start(@Req() req: Request) {
    const user = req.user as AuthenticatedUser | undefined;
    return this.handovers.start(user?.userId);
  }
}
