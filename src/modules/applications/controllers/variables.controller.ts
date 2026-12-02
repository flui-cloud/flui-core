import {
  BadRequestException,
  Controller,
  Get,
  Put,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiParam,
  ApiQuery,
} from '@nestjs/swagger';
import { AppConfigService } from '../services/app-config.service';
import { AppAccessGuard } from '../guards/app-access.guard';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { SECTION } from '../../iam/constants/iam-sections';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  UpsertVariablesDto,
  UpsertClusterVariablesDto,
  AppVariablesResponseDto,
  AppVariablesCombinedResponseDto,
  VariableSetSummaryDto,
  VariableType,
} from '../dto/app-config.dto';
import { DataDoor } from '../../iam/decorators/data-door.decorator';

@ApiTags('Variables')
@ApiBearerAuth()
@Controller('variables')
export class VariablesController {
  constructor(private readonly appConfigService: AppConfigService) {}

  // ── App-scoped ─────────────────────────────────────────────────────────
  //
  //  GET  /variables/applications/:appId?type=all|plain|sensitive
  //  PUT  /variables/applications/:appId?type=plain|sensitive

  // Resource-aware, like every other single-application route: without it any
  // authenticated caller could read the configuration of any application by id,
  // which is another tenancy's data even when the sensitive values are masked.
  @Get('applications/:appId')
  @DataDoor('application')
  @UseGuards(AppAccessGuard)
  @ApiOperation({
    summary: 'Read application variables',
    description:
      'Returns the variables for an application discovered from the K8s Deployment spec. ' +
      'type=all (default): plain values + sensitive keys masked as "****". ' +
      'type=plain: only ConfigMap values. ' +
      'type=sensitive: only Secret keys masked as "****". ' +
      'Sensitive keys declared but not yet delivered come back in `pendingKeys` ' +
      'and appear in neither `data` nor `sensitiveKeys`: this read says WHICH ' +
      'keys are configured and which are still missing, never what any of them is.',
  })
  @ApiParam({ name: 'appId', description: 'Application ID' })
  @ApiQuery({
    name: 'type',
    enum: VariableType,
    required: false,
    description: 'Variable type (default: all)',
  })
  @ApiResponse({ status: 200, type: AppVariablesCombinedResponseDto })
  async getAppVariables(
    @Param('appId') appId: string,
    @Query('type') type: VariableType = VariableType.ALL,
  ): Promise<AppVariablesCombinedResponseDto> {
    return this.appConfigService.getAppVariablesCombined(appId, type);
  }

  @Put('applications/:appId')
  @DataDoor('application')
  @UseGuards(AppAccessGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Upsert application variables',
    description:
      'Writes variables to `applications.env` (the source of truth) and re-renders the cluster resource. ' +
      'Merge, not replace: a key absent from `data` is left alone, and removal is explicit via `deleteKeys`. ' +
      'type=plain → ConfigMap (<slug>-config); type=sensitive → Secret (<slug>-secrets, values base64-encoded). ' +
      '`requestKeys` (type=sensitive only) declares a key as AWAITING a value without carrying one — ' +
      'the agent-safe half of a secret hand-off. Returns the combined view, which never echoes a value back.',
  })
  @ApiParam({ name: 'appId', description: 'Application ID' })
  @ApiQuery({
    name: 'type',
    enum: [VariableType.PLAIN, VariableType.SENSITIVE],
    required: false,
    description: 'Variable type (default: plain)',
  })
  @ApiResponse({ status: 200, type: AppVariablesCombinedResponseDto })
  async upsertAppVariables(
    @Param('appId') appId: string,
    @Body() dto: UpsertVariablesDto,
    @Query('type') type: VariableType = VariableType.PLAIN,
  ): Promise<AppVariablesCombinedResponseDto> {
    if (type === VariableType.SENSITIVE) {
      // A payload that only declares has nothing to write to the cluster: a
      // pending key produces no Secret entry. Calling the upsert anyway would
      // replace the Secret with itself, and would create an empty one for an
      // application that has not been deployed yet.
      const writes =
        Object.keys(dto.data ?? {}).length > 0 || !!dto.deleteKeys?.length;
      if (writes) {
        await this.appConfigService.upsertAppSecret(
          appId,
          dto.data,
          dto.deleteKeys,
        );
      }
      // Delivery first, declaration second: a key given a value in this very
      // call is then "already configured" and the declaration is refused, so
      // the two can never race into a key that is both set and pending.
      if (dto.requestKeys?.length) {
        await this.appConfigService.requestAppSecrets(appId, dto.requestKeys);
      }
    } else {
      if (dto.requestKeys?.length) {
        // Refused rather than ignored: a plain variable has no delivery step to
        // wait for, and silently dropping the field would report success for a
        // hand-off that was never recorded.
        throw new BadRequestException(
          '`requestKeys` applies to sensitive variables only — call this route with type=sensitive.',
        );
      }
      await this.appConfigService.upsertAppConfig(
        appId,
        dto.data,
        dto.deleteKeys,
      );
    }
    return this.appConfigService.getAppVariablesCombined(
      appId,
      VariableType.ALL,
    );
  }

  // ── Cluster-scoped listing ─────────────────────────────────────────────
  //
  //  GET  /variables/clusters/:clusterId/namespaces/:namespace

  // Not app-scoped, so `AppAccessGuard` has no resource to reason about: these
  // read every Flui-managed set in a namespace, across tenants, and one of them
  // is the platform's own configuration. The section is what says "the machine
  // room", and it demands `cluster:read` at global scope.
  @Get('clusters/:clusterId/namespaces/:namespace')
  @DataDoor()
  @RequireSection(SECTION.CLUSTERS)
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: 'List variable sets in a cluster namespace',
    description:
      'Returns all Flui-managed variable sets in the given namespace of a cluster. ' +
      'Filter by type (plain | sensitive | all) and scope (app | system | all). ' +
      'type=plain includes key-value data; type=sensitive returns only key names (values never exposed).',
  })
  @ApiParam({ name: 'clusterId', description: 'Cluster ID' })
  @ApiParam({
    name: 'namespace',
    description: 'Kubernetes namespace (e.g. "default")',
  })
  @ApiQuery({
    name: 'type',
    enum: ['plain', 'sensitive', 'all'],
    required: false,
    description: 'Variable type filter (default: all)',
  })
  @ApiQuery({
    name: 'scope',
    enum: ['app', 'system', 'all'],
    required: false,
    description: 'Scope filter (default: all)',
  })
  @ApiResponse({ status: 200, type: [VariableSetSummaryDto] })
  async listClusterVariables(
    @Param('clusterId') clusterId: string,
    @Param('namespace') namespace: string,
    @Query('type') type: 'plain' | 'sensitive' | 'all' = 'all',
    @Query('scope') scope: 'app' | 'system' | 'all' = 'all',
  ): Promise<VariableSetSummaryDto[]> {
    const results: VariableSetSummaryDto[] = [];

    if (type === 'plain' || type === 'all') {
      const configs = await this.appConfigService.listClusterConfigs(
        clusterId,
        scope,
        namespace,
      );
      results.push(
        ...configs.map((c) => ({
          name: c.name,
          type: VariableType.PLAIN,
          scope: c.scope,
          resourceVersion: c.resourceVersion,
          keys: c.keys,
          data: c.data,
        })),
      );
    }

    if (type === 'sensitive' || type === 'all') {
      const secrets = await this.appConfigService.listClusterSecrets(
        clusterId,
        scope,
        namespace,
      );
      results.push(
        ...secrets.map((s) => ({
          name: s.name,
          type: VariableType.SENSITIVE,
          scope: s.scope,
          resourceVersion: s.resourceVersion,
          keys: s.keys,
        })),
      );
    }

    return results;
  }

  // ── Cluster-scoped read/write by name ──────────────────────────────────
  //
  //  GET  /variables/clusters/:clusterId/namespaces/:namespace/:name
  //  PUT  /variables/clusters/:clusterId/namespaces/:namespace/:name

  @Get('clusters/:clusterId/namespaces/:namespace/:name')
  @DataDoor()
  @RequireSection(SECTION.CLUSTERS)
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: 'Read a variable set by name from a cluster namespace',
    description:
      'Returns variables for the named set in the given namespace. ' +
      'type=plain returns key-value data; type=sensitive returns only key names.',
  })
  @ApiParam({ name: 'clusterId', description: 'Cluster ID' })
  @ApiParam({
    name: 'namespace',
    description: 'Kubernetes namespace (e.g. "default")',
  })
  @ApiParam({
    name: 'name',
    description: 'Variable set name (e.g. flui-api-config, flui-secrets)',
  })
  @ApiQuery({
    name: 'type',
    enum: VariableType,
    required: false,
    description: 'Variable type (default: plain)',
  })
  @ApiResponse({ status: 200, type: AppVariablesResponseDto })
  @ApiResponse({ status: 404, description: 'Variable set not found' })
  async getClusterVariables(
    @Param('clusterId') clusterId: string,
    @Param('namespace') namespace: string,
    @Param('name') name: string,
    @Query('type') type: VariableType = VariableType.PLAIN,
  ): Promise<AppVariablesResponseDto> {
    if (type === VariableType.SENSITIVE) {
      const result = await this.appConfigService.getClusterSecret(
        clusterId,
        name,
        namespace,
      );
      return {
        name: result.name,
        type: VariableType.SENSITIVE,
        scope: result.scope,
        keys: result.keys,
        resourceVersion: result.resourceVersion,
      };
    }
    const result = await this.appConfigService.getClusterConfig(
      clusterId,
      name,
      namespace,
    );
    return {
      name: result.name,
      type: VariableType.PLAIN,
      scope: result.scope,
      data: result.data,
      resourceVersion: result.resourceVersion,
    };
  }

  // Writing is a heavier decision than reading here: a full replace of a
  // ConfigMap any workload or platform component consumes. It sits with the
  // rest of infrastructure management rather than with the read above.
  @Put('clusters/:clusterId/namespaces/:namespace/:name')
  @DataDoor()
  @RequireSection(SECTION.INFRASTRUCTURE)
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Upsert a variable set by name in a cluster namespace',
    description:
      'Replaces a variable set in the given namespace (full replace — keys not in the payload are removed). Existing scope labels are preserved. ' +
      'type=plain → ConfigMap; type=sensitive → Secret (values base64-encoded). ' +
      'The "flui-secrets" set is protected and returns 403.',
  })
  @ApiParam({ name: 'clusterId', description: 'Cluster ID' })
  @ApiParam({
    name: 'namespace',
    description: 'Kubernetes namespace (e.g. "default")',
  })
  @ApiParam({ name: 'name', description: 'Variable set name' })
  @ApiQuery({
    name: 'type',
    enum: VariableType,
    required: false,
    description: 'Variable type (default: plain)',
  })
  @ApiResponse({ status: 200, type: AppVariablesResponseDto })
  @ApiResponse({ status: 403, description: 'Variable set is protected' })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async upsertClusterVariables(
    @Param('clusterId') clusterId: string,
    @Param('namespace') namespace: string,
    @Param('name') name: string,
    @Body() dto: UpsertClusterVariablesDto,
    @Query('type') type: VariableType = VariableType.PLAIN,
  ): Promise<AppVariablesResponseDto> {
    if (type === VariableType.SENSITIVE) {
      const result = await this.appConfigService.upsertClusterSecret(
        clusterId,
        name,
        dto.data,
        namespace,
      );
      return {
        name: result.name,
        type: VariableType.SENSITIVE,
        scope: result.scope,
        keys: result.keys,
        resourceVersion: result.resourceVersion,
      };
    }
    const result = await this.appConfigService.upsertClusterConfig(
      clusterId,
      name,
      dto.data,
      namespace,
    );
    return {
      name: result.name,
      type: VariableType.PLAIN,
      scope: result.scope,
      data: result.data,
      resourceVersion: result.resourceVersion,
    };
  }
}
