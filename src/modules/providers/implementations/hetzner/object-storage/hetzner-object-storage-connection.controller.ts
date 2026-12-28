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
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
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
import {
  ConnectObjectStorageKeyDto,
  HetznerObjectStorageConnectedDto,
  HetznerObjectStorageStatusDto,
  UpdateKeyDestinationsResultDto,
} from '../../../object-storage-keys/object-storage-key.dto';
import { HetznerObjectStorageConnectionService } from './hetzner-object-storage-connection.service';

@ApiTags('Provider Connections')
@ApiBearerAuth()
@Controller('management/providers/hetzner/object-storage')
@RequireSection(SECTION.PROVIDERS)
export class HetznerObjectStorageConnectionController {
  constructor(
    private readonly service: HetznerObjectStorageConnectionService,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
  ) {}

  @Post('connect')
  @InstallationKeys()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Connect the Hetzner key backups use',
    description:
      'It is tried out first: a bucket is created, written to, read and deleted. Refused when it cannot use the buckets backups are already in. Destinations that exist keep the key they hold until they are updated.',
  })
  @ApiCreatedResponse({ type: HetznerObjectStorageConnectedDto })
  connect(
    @Body() dto: ConnectObjectStorageKeyDto,
  ): Promise<HetznerObjectStorageConnectedDto> {
    return this.service.connect(dto);
  }

  @Get('status')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: 'Which key Hetzner backups use, and which destinations hold it',
  })
  @ApiOkResponse({ type: HetznerObjectStorageStatusDto })
  async status(
    @Request() req: { user: AuthenticatedUser },
  ): Promise<HetznerObjectStorageStatusDto> {
    const creds = await this.service.loadCreds();
    const seesNames = await maySeeEverything(
      this.policy,
      req.user,
      IAM_PERMISSION.CLUSTER_READ,
    );
    return {
      ...(await this.service.status(seesNames)),
      region: creds?.region,
    };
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
