import { Controller, Get } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { RequireSection } from '../iam/decorators/require-section.decorator';
import { Sensitivity } from '../mask/decorators/sensitivity.decorator';
import { TerminalFeatureConfig } from './terminal-feature.config';

export class TerminalAvailabilityDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Whether this installation opens a shell on a server from the browser. Off unless its operator turned it on; the way in is then `flui ssh` or a personal key, from the person’s own computer.',
  })
  browserTerminal: boolean;
}

@ApiTags('Clusters')
@ApiBearerAuth()
@Controller('terminal')
export class TerminalAvailabilityController {
  constructor(private readonly feature: TerminalFeatureConfig) {}

  @Get('availability')
  @RequireSection('clusters')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: 'Whether a shell on a server opens from the browser here',
  })
  @ApiOkResponse({ type: TerminalAvailabilityDto })
  availability(): TerminalAvailabilityDto {
    return { browserTerminal: this.feature.enabled };
  }
}
