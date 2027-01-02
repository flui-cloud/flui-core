import {
  Body,
  Controller,
  DefaultValuePipe,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  ParseBoolPipe,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ActionCycle } from '../action-cycle/action-cycle.decorator';
import {
  AppAccessGuard,
  AppAction,
} from '../applications/guards/app-access.guard';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { RequirePermission } from '../iam/decorators/require-permission.decorator';
import { principalFromUser } from '../iam/interfaces/iam.types';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../iam/interfaces/policy-engine.interface';
import {
  ClusterModelsDto,
  GiveModelsDto,
  ModelAccessDto,
  ModelUseDto,
  RenewedKeyDto,
} from './model-access.dto';
import { NO_MODELS_GIVEN } from './model-access.core';
import { ModelAccessService } from './model-access.service';
import { ModelGatewayService } from './model-gateway.service';
import { ModelSourcesService } from './model-sources.service';

const MOST_DAYS = 90;

interface Asked {
  user: AuthenticatedUser;
}

/**
 * Giving an application a model spends an account of the installation, so it
 * asks what connecting that account asked. Reading what an application was
 * given asks no more than reading the application.
 */
@ApiTags('Model access')
@ApiBearerAuth()
@Controller()
export class ModelAccessController {
  constructor(
    private readonly access: ModelAccessService,
    private readonly gateways: ModelGatewayService,
    private readonly sources: ModelSourcesService,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
  ) {}

  /** The permission alone says somewhere. This says on this cluster. */
  private async assertManages(
    user: AuthenticatedUser,
    clusterId: string,
  ): Promise<void> {
    const permission = IAM_PERMISSION.INTEGRATION_MANAGE;
    const principal = principalFromUser(user);
    if (await this.policy.check(principal, permission, { clusterId })) return;
    throw new ForbiddenException(
      `Missing required permission on this cluster: ${permission}`,
    );
  }

  @Get('model-access/clusters/:clusterId')
  @RequirePermission(IAM_PERMISSION.INTEGRATION_MANAGE)
  @ApiOperation({
    summary: 'The models the applications of a cluster can use, and which do',
    description:
      'Models of the providers connected for the whole installation, and of the model servers that run on the cluster.',
  })
  @ApiOkResponse({ type: ClusterModelsDto })
  async ofCluster(
    @Param('clusterId', ParseUUIDPipe) clusterId: string,
    @Request() { user }: Asked,
  ): Promise<ClusterModelsDto> {
    await this.assertManages(user, clusterId);
    const gateway = await this.gateways.of(clusterId);
    const [seen, sources, withheld, applications] = await Promise.all([
      gateway ? this.gateways.look(gateway) : null,
      this.sources.offered(clusterId),
      this.sources.withheld(),
      this.access.onCluster(clusterId),
    ]);
    const months = await this.access.months(applications, seen);
    return {
      gateway: seen?.state ?? 'none',
      sources,
      withheld,
      applications: applications.map((access) =>
        ModelAccessDto.of(access, months.get(access.applicationId)),
      ),
    };
  }

  @Delete('model-access/clusters/:clusterId/gateway')
  @RequirePermission(IAM_PERMISSION.INTEGRATION_MANAGE)
  @HttpCode(HttpStatus.ACCEPTED)
  @ActionCycle({
    action: 'DELETE /model-access/clusters/:clusterId/gateway',
    bind: ['clusterId'],
    sentence: 'remove the model gateway of cluster {clusterId}',
    consequence:
      'Its record of what each application used is deleted with it. Giving a model to an application installs another.',
    outcome: { watch: 'operations' },
  })
  @ApiOperation({
    summary: 'Remove the model gateway of a cluster',
    description: 'Refused while an application uses it.',
  })
  @ApiResponse({ status: 409, description: 'An application still uses it' })
  async removeGateway(
    @Param('clusterId', ParseUUIDPipe) clusterId: string,
    @Request() { user }: Asked,
  ): Promise<void> {
    await this.assertManages(user, clusterId);
    await this.access.removeGateway(clusterId, { userId: user.userId });
  }

  @Get('applications/:appId/model-access')
  @UseGuards(AppAccessGuard)
  @AppAction(IAM_PERMISSION.APP_READ)
  @ApiOperation({ summary: 'The models an application was given' })
  @ApiOkResponse({ type: ModelAccessDto })
  @ApiResponse({ status: 404, description: 'It was given none' })
  async ofApplication(
    @Param('appId', ParseUUIDPipe) appId: string,
  ): Promise<ModelAccessDto> {
    const found = await this.access.withMonth(appId);
    if (!found) {
      throw new NotFoundException({
        code: NO_MODELS_GIVEN,
        message: 'This application was given no models.',
      });
    }
    return ModelAccessDto.of(found.access, found.month);
  }

  @Put('applications/:appId/model-access')
  @UseGuards(AppAccessGuard)
  @RequirePermission(IAM_PERMISSION.INTEGRATION_MANAGE)
  @ActionCycle({
    action: 'PUT /applications/:appId/model-access',
    bind: ['appId'],
    sentence: 'let application {appId} use models and change its limits',
    consequence:
      'The application gets an address and a key of its own, which work with these models only. What it asks a provider leaves the cluster, and the account of the installation pays for it.',
    outcome: 'saved',
  })
  @ApiOperation({
    summary: 'Give an application the models it may use',
    description:
      'Writes an OpenAI-compatible address, a key of its own and the first model into the variables of the application, which reads them at its next start. Takes the place of what it was given before; its key stays the same. The first time on a cluster it installs the model gateway, which takes a few minutes.',
  })
  @ApiOkResponse({ type: ModelAccessDto })
  async give(
    @Param('appId', ParseUUIDPipe) appId: string,
    @Body() asked: GiveModelsDto,
    @Request() { user }: Asked,
  ): Promise<ModelAccessDto> {
    return ModelAccessDto.of(
      await this.access.give(appId, asked, {
        userId: user.userId,
        userEmail: user.email,
      }),
    );
  }

  @Post('applications/:appId/model-access/key')
  @UseGuards(AppAccessGuard)
  @RequirePermission(IAM_PERMISSION.INTEGRATION_MANAGE)
  @HttpCode(HttpStatus.OK)
  @ActionCycle({
    action: 'POST /applications/:appId/model-access/key',
    bind: ['appId'],
    sentence: 'replace the key application {appId} uses its models with',
    consequence:
      'The key it has now stops working. The application gets the new one when it starts again.',
    outcome: 'saved',
  })
  @ApiOperation({
    summary: 'Replace the key an application uses its models with',
    description:
      'With `show` the new key is in the answer, this once: for an application that is told its models in its own pages rather than in its variables.',
  })
  @ApiQuery({ name: 'show', required: false, type: Boolean })
  @ApiOkResponse({ type: RenewedKeyDto })
  async renewKey(
    @Param('appId', ParseUUIDPipe) appId: string,
    @Query('show', new DefaultValuePipe(false), ParseBoolPipe) show: boolean,
  ): Promise<RenewedKeyDto> {
    const access = await this.access.renewKey(appId);
    return {
      ...ModelAccessDto.of(access),
      ...(show && (await this.access.shown(access))),
    };
  }

  @Delete('applications/:appId/model-access')
  @UseGuards(AppAccessGuard)
  @RequirePermission(IAM_PERMISSION.INTEGRATION_MANAGE)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ActionCycle({
    action: 'DELETE /applications/:appId/model-access',
    bind: ['appId'],
    sentence: 'take its models away from application {appId}',
    consequence:
      'Its key stops working, and the variables Flui wrote for it are removed.',
    outcome: 'returned',
  })
  @ApiOperation({ summary: 'Take its models away from an application' })
  async take(@Param('appId', ParseUUIDPipe) appId: string): Promise<void> {
    await this.access.take(appId);
  }

  @Get('applications/:appId/model-access/usage')
  @UseGuards(AppAccessGuard)
  @AppAction(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'What an application used of each model',
    description:
      'Requests and tokens, as the gateway counted them. It never keeps what was asked or answered.',
  })
  @ApiQuery({
    name: 'days',
    required: false,
    description: 'Up to 90. 30 by default.',
  })
  @ApiOkResponse({ type: [ModelUseDto] })
  usage(
    @Param('appId', ParseUUIDPipe) appId: string,
    @Query('days', new DefaultValuePipe(30), ParseIntPipe) days: number,
  ): Promise<ModelUseDto[]> {
    return this.access.usage(appId, Math.min(Math.max(days, 1), MOST_DAYS));
  }
}
