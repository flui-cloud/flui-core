import {
  Controller,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { SandboxTestGuestDto } from './dto/sandbox-guest-test.dto';
import {
  GUEST_TEST_ROUTE_ENV,
  SandboxGuestTestService,
  guestTestRouteEnabled,
} from './services/sandbox-guest-test.service';

@ApiTags('Sandbox')
@Controller('sandbox/guests')
export class SandboxGuestTestController {
  constructor(private readonly guests: SandboxGuestTestService) {}

  @Post('test')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission(IAM_PERMISSION.IAM_MANAGE_USERS)
  @ApiOperation({
    summary:
      'TEST ONLY: create a demo guest who may deploy, with a password and a key that act as it',
    description: `Test route for loading a live demo with guests who deploy. Answers 404 unless ${GUEST_TEST_ROUTE_ENV}=true. Creates the identity-provider account with a password, the local guest enrolled as a first sign-in would be, its trial marked invited by the caller, and an API key; the password and the key are returned once.`,
  })
  @ApiResponse({ status: 201, type: SandboxTestGuestDto })
  @ApiResponse({ status: 404, description: 'The test route is switched off' })
  async create(@Req() req: Request): Promise<SandboxTestGuestDto> {
    if (!guestTestRouteEnabled()) {
      throw new NotFoundException('Cannot POST /sandbox/guests/test');
    }
    const caller = req.user as AuthenticatedUser | undefined;
    return this.guests.create(caller?.userId ?? null);
  }
}
