import {
  Body,
  Controller,
  Delete,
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
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { InstallationKeys } from '../../iam/decorators/installation-keys.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { SECTION } from '../../iam/constants/iam-sections';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../../iam/interfaces/policy-engine.interface';
import { maySeeEverything } from '../../iam/utils/may-see-everything';
import { OwnAddressService } from '../../management/services/own-address.service';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import {
  ConnectDnsKeyDto,
  DnsKeyChangeDto,
  DnsKeyFormDto,
  DnsKeyStatusDto,
} from '../dto/dns-key.dto';
import { DnsKeyService } from '../services/dns-key.service';

@ApiTags('Provider Connections')
@ApiBearerAuth()
@ApiParam({ name: 'provider', type: String, example: DnsProvider.HETZNER })
@Controller('management/providers/:provider/dns-key')
@RequireSection(SECTION.PROVIDERS)
export class DnsKeyController {
  constructor(
    private readonly service: DnsKeyService,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
    private readonly ownAddress: OwnAddressService,
  ) {}

  @Get()
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({ summary: 'Which key DNS records and certificates use' })
  @ApiOkResponse({ type: DnsKeyStatusDto })
  async status(
    @Param('provider') provider: DnsProvider,
    @Request() req: { user: AuthenticatedUser },
  ): Promise<DnsKeyStatusDto> {
    return this.service.status(
      provider,
      await maySeeEverything(
        this.policy,
        req.user,
        IAM_PERMISSION.CLUSTER_READ,
      ),
    );
  }

  @Get('form')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({ summary: 'What to fill in to connect a key made for DNS' })
  @ApiOkResponse({ type: DnsKeyFormDto })
  async form(@Param('provider') provider: DnsProvider): Promise<DnsKeyFormDto> {
    const form = this.service.form(provider);
    return form.guide
      ? { ...form, guide: await this.ownAddress.inGuide(form.guide) }
      : form;
  }

  @Post()
  @HttpCode(200)
  @InstallationKeys()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Connect a key made for DNS',
    description:
      'Optional. DNS records and certificates then use it instead of the account key, and the copy each cluster keeps is renewed. Refused when it does not see every zone Flui uses there.',
  })
  @ApiOkResponse({ type: DnsKeyChangeDto })
  connect(
    @Param('provider') provider: DnsProvider,
    @Body() dto: ConnectDnsKeyDto,
  ): Promise<DnsKeyChangeDto> {
    return this.service.connect(provider, dto);
  }

  @Delete()
  @InstallationKeys()
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Remove the DNS key and go back to the account key',
  })
  @ApiOkResponse({ type: DnsKeyChangeDto })
  remove(@Param('provider') provider: DnsProvider): Promise<DnsKeyChangeDto> {
    return this.service.remove(provider);
  }
}
