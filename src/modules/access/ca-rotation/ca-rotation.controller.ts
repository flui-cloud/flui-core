import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { SECTION } from '../../iam/constants/iam-sections';
import { InstallationKeys } from '../../iam/decorators/installation-keys.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { CaRotationService } from './ca-rotation.service';
import { PromoteCaRotationDto, StartCaRotationDto } from './ca-rotation.dto';

/**
 * The SSH CA signs root certificates every node accepts: rotating it is an
 * installation key, held over the whole installation.
 */
@ApiTags('SSH CA')
@ApiBearerAuth()
@Controller('access/ca/rotations')
@RequireSection(SECTION.INFRASTRUCTURE)
@RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
@InstallationKeys()
export class CaRotationController {
  constructor(private readonly rotations: CaRotationService) {}

  @Get('current')
  @ApiOperation({ summary: 'The SSH CA rotation under way, or the last one' })
  current() {
    return this.rotations.current();
  }

  @Post()
  @ApiOperation({
    summary:
      'Start rotating the SSH CA: every node is told to trust the new key beside the old one',
  })
  start(@Body() body: StartCaRotationDto, @Req() req: Request) {
    const user = req.user as AuthenticatedUser | undefined;
    return this.rotations.start(body.publicKey, user?.userId);
  }

  @Post(':id/promote')
  @ApiOperation({
    summary:
      'Hand over the new private key once every node trusts it; Flui signs with it from then on',
  })
  promote(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: PromoteCaRotationDto,
  ) {
    return this.rotations.promote(id, body.privateKey);
  }

  @Post(':id/cancel')
  @ApiOperation({
    summary:
      'Before the promotion: every node goes back to trusting the old key alone',
  })
  cancel(@Param('id', ParseUUIDPipe) id: string) {
    return this.rotations.cancel(id);
  }
}
