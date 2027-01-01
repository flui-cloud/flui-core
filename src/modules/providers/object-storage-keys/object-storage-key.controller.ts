import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Request,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { SECTION } from '../../iam/constants/iam-sections';
import { InstallationKeys } from '../../iam/decorators/installation-keys.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../../iam/interfaces/policy-engine.interface';
import { maySeeEverything } from '../../iam/utils/may-see-everything';
import {
  ConnectObjectStorageKeyDto,
  ObjectStorageKeyFormDto,
  ObjectStorageKeyStatusDto,
  UpdateKeyDestinationsResultDto,
} from './object-storage-key.dto';
import { StorageKeyConnections } from './storage-key-connections';

@ApiTags('Provider Connections')
@ApiBearerAuth()
@Controller('management/providers/:provider/object-storage')
@RequireSection(SECTION.PROVIDERS)
export class ObjectStorageKeyController {
  constructor(
    private readonly connections: StorageKeyConnections,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
  ) {}

  @Get('form')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: 'What to ask for to connect a key for backups',
    description:
      'The fields, the places the storage can be in with their published price, and the steps that make the key at the provider.',
  })
  @ApiOkResponse({ type: ObjectStorageKeyFormDto })
  form(@Param('provider') provider: string): ObjectStorageKeyFormDto {
    return this.connections.of(provider).form();
  }

  @Post('connect')
  @HttpCode(200)
  @InstallationKeys()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Connect a key that only reaches storage',
    description:
      'Backups then use this key. It is tried out first: a bucket is created, written to, read and deleted. Refused when it cannot use the buckets backups are already in. Destinations that exist keep the key they hold until they are updated. The provider does not have to be connected for servers.',
  })
  @ApiOkResponse({ type: ObjectStorageKeyStatusDto })
  connect(
    @Param('provider') provider: string,
    @Body() dto: ConnectObjectStorageKeyDto,
  ): Promise<ObjectStorageKeyStatusDto> {
    return this.connections.of(provider).connect(dto);
  }

  @Get('status')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: 'Which key backups use, and which destinations hold it',
  })
  @ApiOkResponse({ type: ObjectStorageKeyStatusDto })
  async status(
    @Param('provider') provider: string,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<ObjectStorageKeyStatusDto> {
    const keys = this.connections.of(provider);
    return keys.status(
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
  updateDestinations(
    @Param('provider') provider: string,
  ): Promise<UpdateKeyDestinationsResultDto> {
    return this.connections.of(provider).updateDestinations();
  }
}
