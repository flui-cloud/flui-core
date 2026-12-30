import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Request,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { AuthenticatedUser } from '../../../../auth/interfaces/authenticated-user.interface';
import { InstallationKeys } from '../../../../iam/decorators/installation-keys.decorator';
import { RequirePermission } from '../../../../iam/decorators/require-permission.decorator';
import { RequireSection } from '../../../../iam/decorators/require-section.decorator';
import { IAM_PERMISSION } from '../../../../iam/constants/iam-permissions';
import { SECTION } from '../../../../iam/constants/iam-sections';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../../../../iam/interfaces/policy-engine.interface';
import { maySeeEverything } from '../../../../iam/utils/may-see-everything';
import { Sensitivity } from '../../../../mask/decorators/sensitivity.decorator';
import { ScalewayObjectStorageConnectionService } from './scaleway-object-storage-connection.service';
import {
  ConnectObjectStorageKeyDto,
  ObjectStorageKeyStatusDto,
  UpdateKeyDestinationsResultDto,
} from '../../../object-storage-keys/object-storage-key.dto';

const REGIONS = ['fr-par', 'nl-ams', 'pl-waw'];

export class ConnectScalewayObjectStorageDto extends ConnectObjectStorageKeyDto {
  @ApiPropertyOptional({
    enum: REGIONS,
    description: 'Where the key is tried out (default: fr-par)',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsIn(REGIONS)
  region?: string;
}

@ApiTags('Provider Connections')
@ApiBearerAuth()
@Controller('management/providers/scaleway/object-storage')
@RequireSection(SECTION.PROVIDERS)
export class ScalewayObjectStorageConnectionController {
  constructor(
    private readonly service: ScalewayObjectStorageConnectionService,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
  ) {}

  @Post('connect')
  @HttpCode(200)
  @InstallationKeys()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Connect a Scaleway key that only reaches storage',
    description:
      'Optional. Backups then use this key instead of the account key. It is tried out first: a bucket is created, written to, read and deleted. Refused when it cannot use the buckets backups are already in. Destinations that exist keep the key they hold until they are updated.',
  })
  @ApiOkResponse({ type: ObjectStorageKeyStatusDto })
  connect(
    @Body() dto: ConnectScalewayObjectStorageDto,
  ): Promise<ObjectStorageKeyStatusDto> {
    return this.service.connect(dto);
  }

  @Get('status')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: 'Which key Scaleway backups use, and which destinations hold it',
  })
  @ApiOkResponse({ type: ObjectStorageKeyStatusDto })
  async status(
    @Request() req: { user: AuthenticatedUser },
  ): Promise<ObjectStorageKeyStatusDto> {
    return this.service.status(
      await maySeeEverything(
        this.policy,
        req.user,
        IAM_PERMISSION.CLUSTER_READ,
      ),
    );
  }

  @Post('update-destinations')
  @HttpCode(200)
  @InstallationKeys()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Give the key in use to destinations that hold an older one',
    description:
      'Each destination is updated only if the key can write to its bucket and read from it. A key its owner gave is left alone. The databases that keep an old key until their next successful backup are listed.',
  })
  @ApiOkResponse({ type: UpdateKeyDestinationsResultDto })
  updateDestinations(): Promise<UpdateKeyDestinationsResultDto> {
    return this.service.updateDestinations();
  }
}
