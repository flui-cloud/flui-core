import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  BootstrapAdminPasswordService,
  BootstrapPasswordView,
} from '../services/bootstrap-admin-password.service';

@ApiTags('auth')
@ApiBearerAuth()
@Controller('auth/bootstrap-admin')
@UseGuards(JwtAuthGuard)
@RequireSection('access')
export class BootstrapAdminController {
  constructor(private readonly password: BootstrapAdminPasswordService) {}

  @Get('password')
  @RequirePermission(IAM_PERMISSION.IAM_MANAGE_USERS)
  @ApiOperation({
    summary: 'Whether the first administrator password still works',
    description:
      '`initial` while the password the installation was created with still signs in, `changed` once the administrator changed it, `unknown` (with a reason) when the identity provider cannot tell.',
  })
  passwordState(): Promise<BootstrapPasswordView> {
    return this.password.state();
  }
}
