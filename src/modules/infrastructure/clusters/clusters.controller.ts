import {
  Controller,
  GoneException,
  HttpCode,
  Get,
  Post,
  Delete,
  Patch,
  Param,
  Body,
  Query,
  Header,
  Req,
  BadRequestException,
  ForbiddenException,
  Inject,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiParam,
  ApiBody,
  ApiQuery,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { ActionCycle } from '../../action-cycle/action-cycle.decorator';
import { RequireSection } from '../../iam/decorators/require-section.decorator';
import { RequirePermission } from '../../iam/decorators/require-permission.decorator';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { ClustersService } from './clusters.service';
import {
  CreateClusterDto,
  CreateClusterResponseDto,
} from './dto/create-cluster.dto';
import { ClusterResponseDto } from './dto/cluster-response.dto';
import { UpdateClusterMetadataDto } from './dto/update-cluster-metadata.dto';
import { UpdateNodeMetadataDto } from './dto/update-node-metadata.dto';
import { FirewallsService } from '../firewalls/services/firewalls.service';
import { ProviderFirewallDto } from '../../providers/dto/firewall.dto';
import {
  ReconcileTagsDto,
  ReconcileTagsResponseDto,
} from './dto/reconcile-tags.dto';
import {
  ReconcileFirewallsDto,
  ReconcileFirewallsResponseDto,
} from './dto/reconcile-firewalls.dto';
import {
  ReconcileStatusDto,
  ReconcileStatusResponseDto,
  ClusterPowerOperationResponseDto,
} from './dto/cluster-power-management.dto';
import { GrafanaDatasourceService } from 'src/modules/grafana/services/grafana-datasource.service';
import { ClusterType } from './entities/cluster.entity';
import { ClusterBillingService } from './services/cluster-billing.service';
import { ClusterBillingResponseDto } from './dto/cluster-billing.dto';
import { ResourceAvailabilityResponseDto } from './dto/resource-availability.dto';
import { BuildResourcesResponseDto } from './dto/build-resources.dto';
import { ResourceProfilesService } from '../../images/services/resource-profiles.service';
import { KubernetesService } from '../shared/services/kubernetes.service';
import { ClusterAutoscaleService } from './services/cluster-autoscale.service';
import { UpdateClusterAutoscaleDto } from './dto/update-cluster-autoscale.dto';
import {
  AutoscaleDefaultsDto,
  AutoscaleStatusDto,
} from './dto/autoscale-status.dto';
import { ClusterVNetService } from './services/cluster-vnet.service';
import {
  AttachClusterToVNetResponseDto,
  UpdateClusterVNetDto,
} from './dto/update-cluster-vnet.dto';
import {
  ClusterScalingService,
  NODES_THROUGH_GROUP,
} from './services/cluster-scaling.service';
import { NodeAccessRecoveryService } from './services/node-access-recovery.service';
import { byOf } from '../scaling/scaling-actor';
import { ClusterStorageService } from './services/cluster-storage.service';
import { NodeDisksService } from './services/node-disks.service';
import { ClusterStorageUsageService } from './services/cluster-storage-usage.service';
import {
  ControlRestoreDto,
  ControlRestorePlanResponseDto,
  RebuildClusterDto,
  RebuildClusterResponseDto,
  RebuildPlanResponseDto,
} from './dto/rebuild-cluster.dto';
import { ClusterRebuildService } from './services/cluster-rebuild.service';
import { Request } from 'express';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RemoveWorkerResponseDto } from './dto/remove-worker.dto';
import { RegisterByosNodeDto } from './dto/register-byos-node.dto';
import { EnsureByosVNetDto } from './dto/byos-vnet.dto';
import {
  IssueJoinTokenDto,
  IssuedJoinTokenResponseDto,
  CompleteJoinDto,
  ByosMasterInstallCommandDto,
} from './dto/join-token.dto';
import { ByosNodeJoinService } from './services/byos-node-join.service';
import { ByosMasterInstallService } from './services/byos-master-install.service';
import { ByosVNetService } from './services/byos-vnet.service';
import { Public } from '../../auth/decorators/public.decorator';
import { ClusterStorageStatusDto } from './dto/cluster-storage.dto';
import { ClusterCapacityService } from './services/cluster-capacity.service';
import { ClusterCapacityPlanDto } from './dto/cluster-capacity-plan.dto';
import { FleetHistoryDto } from './dto/fleet-history.dto';
import { FleetHistoryService } from './services/fleet-history.service';
import { ClusterNodeScalingService } from './services/cluster-node-scaling.service';
import { ScaleNodeDto, ExpandSharedVolumeDto } from './dto/scale-node.dto';
import { OrphanVolumesService } from './services/orphan-volumes.service';
import { CloudProvider } from 'src/modules/providers/enums/cloud-provider.enum';
import { ClusterValidationService } from './services/cluster-validation.service';
import { NameAvailabilityResponseDto } from './dto/name-availability.dto';
import { WorkloadProviderResponseDto } from './dto/workload-provider.dto';
import { ClusterCreationService } from './services/cluster-creation.service';
import { ApiServerSanService } from '../networking/services/api-server-san.service';
import { DataDoor } from '../../iam/decorators/data-door.decorator';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../../iam/interfaces/policy-engine.interface';
import { principalFromUser } from '../../iam/interfaces/iam.types';
import { holdsEverywhere } from '../../iam/utils/holds-everywhere';
import { ceilingWithholds } from '../../auth/utils/credential-ceiling.util';
import { noteDataAccess } from '../../audit/audit-request';
import {
  assertWritableClusterMetadata,
  assertWritableNodeMetadata,
} from './utils/writable-metadata.util';
import { HaPlanResponseDto } from './dto/ha-creation-plan.dto';

export const CLUSTER_ACCESS_NEEDS_DATA_ACCESS =
  'Your own SSH keys or OS image on a new cluster give a shell on its nodes, ' +
  'which requires the data:access permission. Create the cluster without ' +
  'sshKeys and image, or ask an administrator for data:access.';

/**
 * `@RequireSection(...)` sits on each route instead of on the class, which is
 * where the sibling controllers (servers, vnets, operations) carry it.
 *
 * Not a stylistic choice: four reads here — the cluster list, `:id`, `:id/nodes`
 * and `:id/resource-availability` — are what the deploy wizard calls, and an
 * operator holds `app:create` without `cluster:manage`, so a class-level gate
 * would answer 403 to the deploy flow of every non-admin.
 *
 * Every other read that no caller needs now carries its section. What is left
 * open, and why, is exactly three things:
 *
 * - the four deploy-wizard reads above;
 * - `:id/billing` and `:id/storage`, which the dashboard calls from tabs a
 *   non-admin can open — gating them takes a screen away, so it is a decision
 *   rather than a decorator;
 * - `autoscale/defaults` and `:id/autoscale/status`, see the note above them.
 *
 * The four deploy-wizard reads ask for `app:read`: three through
 * `@RequirePermission(APP_READ)`, and `:id/nodes` in its handler, because an
 * agent key reaches it with `cluster:read` alone. Not a section, and not
 * `cluster:read`, which would be the honest name. Every rung of the role ladder
 * holds `cluster:read` now, but the **sandbox guest does not**, and it reaches
 * these reads for real through the fence — so naming the honest permission
 * would take the public demonstration down in one line while looking like a
 * tidy-up. `app:read` is what every principal that reaches them today already
 * holds, so it takes nothing from anybody; what it buys is that the credential
 * ceiling can see the routes at all, since it reads `@RequirePermission` and
 * `@AppAction` and nothing else.
 *
 * Moving them to `cluster:read` to close the gap between the name and the
 * permission is explicitly *not* the fix: the gap is one guest role wide, and
 * closing it that way trades a naming blemish for a broken demo.
 */
@ApiTags('Infrastructure - Clusters')
@ApiBearerAuth()
@Controller('infrastructure/clusters')
export class ClustersController {
  constructor(
    private readonly clustersService: ClustersService,
    private readonly firewallsService: FirewallsService,
    private readonly grafanaDatasourceService: GrafanaDatasourceService,
    private readonly clusterBillingService: ClusterBillingService,
    private readonly resourceProfilesService: ResourceProfilesService,
    private readonly kubernetesService: KubernetesService,
    private readonly clusterAutoscaleService: ClusterAutoscaleService,
    private readonly clusterVNetService: ClusterVNetService,
    private readonly clusterScalingService: ClusterScalingService,
    private readonly clusterStorageService: ClusterStorageService,
    private readonly clusterStorageUsageService: ClusterStorageUsageService,
    private readonly nodeDisksService: NodeDisksService,
    private readonly clusterCapacityService: ClusterCapacityService,
    private readonly clusterNodeScalingService: ClusterNodeScalingService,
    private readonly orphanVolumesService: OrphanVolumesService,
    private readonly byosNodeJoinService: ByosNodeJoinService,
    private readonly byosMasterInstall: ByosMasterInstallService,
    private readonly byosVNetService: ByosVNetService,
    private readonly apiServerSanService: ApiServerSanService,
    private readonly fleetHistoryService: FleetHistoryService,
    private readonly clusterRebuildService: ClusterRebuildService,
    private readonly clusterValidationService: ClusterValidationService,
    private readonly clusterCreationService: ClusterCreationService,
    private readonly nodeAccessRecovery: NodeAccessRecoveryService,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
  ) {}

  @Get('name-availability')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Check whether a cluster name is free to use',
    description:
      "Checks both Flui's own records and the cloud provider's real server " +
      'inventory for a collision. A cluster soft-deleted in our DB frees its ' +
      "name here too, but that alone doesn't mean its server actually left " +
      'the provider (e.g. after a force delete) — this catches that case ' +
      'before a new cluster spends minutes provisioning into it.',
  })
  @ApiQuery({ name: 'name', description: 'Proposed cluster name' })
  @ApiQuery({ name: 'provider', description: 'Target cloud provider' })
  @ApiResponse({ status: 200, type: NameAvailabilityResponseDto })
  async checkNameAvailability(
    @Query('name') name: string,
    @Query('provider') provider: CloudProvider,
  ): Promise<NameAvailabilityResponseDto> {
    return this.clusterValidationService.checkNameAvailability(name, provider);
  }

  @Get('workload-providers/:provider')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Whether a workload cluster on this provider can be created here',
    description:
      'Answers before anything is filled in: a workload cluster on a provider ' +
      "other than the control cluster's needs a private path between the two. " +
      'Creating one runs the same check and refuses with ' +
      '`CROSS_PROVIDER_NOT_ALLOWED` where this says `allowed: false`.',
  })
  @ApiParam({ name: 'provider', enum: CloudProvider })
  @ApiResponse({ status: 200, type: WorkloadProviderResponseDto })
  async workloadProvider(
    @Param('provider') provider: CloudProvider,
  ): Promise<WorkloadProviderResponseDto> {
    return this.clusterCreationService.workloadProviderVerdict(provider);
  }

  @Get('high-availability/plan')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'What a cluster across three locations would be bought as',
    description:
      "Buys nothing. For a provider and the first server's location: the three " +
      'servers with their size and role, each location taking the first of ' +
      '`shapes` it has available now, or why it cannot be created, with the ' +
      'sizes every location has. Creating the cluster gives the same answer.',
  })
  @ApiQuery({ name: 'provider', enum: CloudProvider })
  @ApiQuery({ name: 'region', description: "The first server's location." })
  @ApiQuery({
    name: 'shapes',
    description: 'Sizes in order of preference, comma separated.',
  })
  @ApiQuery({ name: 'completeLater', required: false, type: Boolean })
  @ApiResponse({ status: 200, type: HaPlanResponseDto })
  async highAvailabilityPlan(
    @Query('provider') provider: CloudProvider,
    @Query('region') region: string,
    @Query('shapes') shapes: string,
    @Query('completeLater') completeLater?: string,
  ): Promise<HaPlanResponseDto> {
    return this.clusterCreationService.previewHighAvailability({
      provider,
      region,
      shapes: (shapes ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      completeLater: completeLater === 'true',
    });
  }

  @Get('orphan-volumes')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'List Flui-managed block storage volumes not tied to any cluster',
    description:
      'Scans Hetzner and Scaleway for volumes carrying the managed-by=flui-cloud tag whose IDs do not match any cluster.sharedStorageVolumeId in the DB. Useful to recover orphan resources left behind by past destroys.',
  })
  async listOrphanVolumes() {
    return this.orphanVolumesService.scan();
  }

  @Delete('orphan-volumes/:provider/:volumeId')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Detach and delete an orphan Flui-managed volume',
    description:
      'Refuses to delete if the volume is still referenced by an existing cluster. Pass volumeId in the provider canonical format (Hetzner: numeric; Scaleway: <zone>:<uuid>).',
  })
  async deleteOrphanVolume(
    @Param('provider') provider: string,
    @Param('volumeId') volumeId: string,
  ) {
    return this.orphanVolumesService.cleanup(
      provider as CloudProvider,
      volumeId,
    );
  }

  @Post(':id/workers')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @HttpCode(410)
  @ApiOperation({
    summary: 'Gone: nodes are added through the scaling group',
    deprecated: true,
    description:
      "A cluster's nodes change through its scaling group. Raise the group's minimum (PATCH /infrastructure/scaling-groups/:id); a manual group then proposes the machine and a person approves it (approve-purchase).",
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiResponse({
    status: 410,
    description: 'Nodes change through the scaling group',
  })
  addWorkers(): never {
    throw new GoneException(NODES_THROUGH_GROUP);
  }

  @Post(':id/nodes/:nodeId/recover-access')
  @DataDoor()
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ActionCycle({
    action: 'POST /infrastructure/clusters/:id/nodes/:nodeId/recover-access',
    bind: ['id', 'nodeId'],
    sentence:
      'get back into node {nodeId} of cluster {id} through its provider',
    consequence:
      'On OVH the node is rebooted twice: once into a rescue system that resets its host firewall on its own disk, once back into itself, and the firewall is applied again. On Hetzner and Scaleway port 22 is opened on the provider firewall to the one address given, until you remove it.',
    outcome: 'operation',
  })
  @ApiOperation({
    summary:
      'Emergency access to a node whose SSH is closed, through the provider',
    description:
      "OVH: rescue from a Debian image found by name, reset Flui's host firewall on the node's disk, boot it again, re-apply the firewall. Hetzner/Scaleway: open 22 on the provider firewall to `sourceIp` (the caller's address when omitted). BYOS: refused — the machine's owner holds its console. Returns an operation.",
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiParam({ name: 'nodeId', description: 'Cluster node ID or server name' })
  async recoverAccess(
    @Param('id') clusterId: string,
    @Param('nodeId') nodeId: string,
    @Body() body: { sourceIp?: string } | undefined,
    @Req()
    req: Record<string, unknown> & { ip?: string },
  ) {
    const caller = req.ip ?? null;
    const operation = await this.nodeAccessRecovery.start(
      clusterId,
      nodeId,
      body?.sourceIp ?? caller,
      byOf(req) ?? 'a person',
    );
    return { operation_id: operation.id, status: 'pending' };
  }

  @Delete(':id/workers/:nodeId')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  // Bound to the node, not to the cluster: "always" here concedes removing
  // THIS node, which is a permission that spends itself the first time it is
  // used. The estimate is the capacity plan — what the cluster is left with.
  @ActionCycle({
    action: 'DELETE /infrastructure/clusters/:id/workers/:nodeId',
    bind: ['id', 'nodeId'],
    sentence: 'drain and delete worker node {nodeId} of cluster {id}',
    estimate: '/infrastructure/clusters/:id/capacity-plan',
    outcome: 'operation',
  })
  @ApiOperation({
    summary: 'Detach a machine you attached yourself',
    description:
      'Only for a machine a person attached (a BYOS node): drains it and removes it from the cluster. ' +
      'Every node Flui bought goes back through the scaling group, by lowering its minimum (410 here). ' +
      'Cannot be used on the master node or below the floor.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiParam({ name: 'nodeId', description: 'Cluster node ID (worker)' })
  @ApiResponse({ status: 202, type: RemoveWorkerResponseDto })
  @ApiResponse({ status: 400, description: 'Invalid request' })
  @ApiResponse({ status: 404, description: 'Cluster or node not found' })
  async removeWorker(
    @Param('id') clusterId: string,
    @Param('nodeId') nodeId: string,
    @Req() req: Record<string, unknown>,
  ): Promise<RemoveWorkerResponseDto> {
    const operation = await this.clusterScalingService.removeAttachedWorker(
      clusterId,
      nodeId,
      byOf(req),
    );
    return {
      operation_id: operation.id,
      resource_id: operation.resourceId,
      status: 'pending',
      estimated_duration: '2-3 minutes',
      created_at: operation.createdAt,
    };
  }

  @Get('control-restore/plan')
  @RequireSection('infrastructure')
  // Reading: the section already asks what managing clusters asks.
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary:
      'What restoring the previous control cluster’s applications onto this one would do',
    description:
      'For an installation rebuilt from a platform backup: the applications that ran on the ' +
      'control cluster it was restored from still name that cluster. Says, per application, ' +
      'whether it can come back onto this installation’s control cluster, what its data comes ' +
      'back from, and which applications it waits for. `candidates` lists every earlier control ' +
      'cluster with applications recorded on it; name one with `from` when there is more than one. ' +
      '`refusals` is empty when the restore can start.',
  })
  @ApiQuery({
    name: 'from',
    required: false,
    description: 'The earlier control cluster ID',
  })
  @ApiResponse({ status: 200, type: ControlRestorePlanResponseDto })
  async controlRestorePlan(
    @Query('from') from?: string,
  ): Promise<ControlRestorePlanResponseDto> {
    return this.clusterRebuildService.planControlRestore(from || undefined);
  }

  @Post('control-restore')
  @DataDoor()
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ActionCycle({
    action: 'POST /infrastructure/clusters/control-restore',
    sentence:
      'restore the applications of the previous control cluster onto this control cluster',
    consequence:
      'Each application recorded on the earlier control cluster is re-created on this ' +
      'control cluster with its database and volumes restored from the latest backups, ' +
      'and its published names are moved here; one that fails keeps where it got to and ' +
      'a second run continues it, nothing is rolled back',
    outcome: 'operation',
  })
  @ApiOperation({
    summary:
      'Restore the previous control cluster’s applications onto this one',
    description:
      'Runs the plan first and refuses with 400 if it has any refusal, except the capacity one ' +
      'when `force` is set. Then, per application ' +
      'and dependencies first: re-point the records, put the data back, deploy, load a dump, ' +
      're-point the endpoints, re-arm its backups. Never rolls back — a re-run continues each ' +
      'application from where it stopped. Returns an operation to follow.',
  })
  @ApiBody({ type: ControlRestoreDto })
  @ApiResponse({ status: 202, type: RebuildClusterResponseDto })
  @ApiResponse({ status: 400, description: 'The plan refused' })
  async controlRestore(
    @Req() req: Request,
    @Body() dto: ControlRestoreDto,
  ): Promise<RebuildClusterResponseDto> {
    const userId = (req.user as AuthenticatedUser | undefined)?.userId ?? '';
    const operation = await this.clusterRebuildService.startControlRestore(
      userId,
      {
        fromId: dto.from,
        includeStopped: dto.includeStopped,
        force: dto.force,
      },
    );
    return {
      operation_id: operation.id,
      status: 'pending',
      applications: operation.totalSteps,
    };
  }

  @Get(':id/rebuild-plan')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'What rebuilding this cluster onto another would do',
    description:
      'Reads the applications recorded against the lost cluster and says, per ' +
      'application, whether it can come back and what it will come back with. ' +
      '`refusals` is empty when the rebuild can start; anything in it stops the ' +
      'whole operation, including the source still answering — a reachable ' +
      'cluster is not lost, and moving one is a migration, not a rebuild.',
  })
  @ApiParam({ name: 'id', description: 'The lost cluster' })
  @ApiQuery({ name: 'to', description: 'The destination cluster ID' })
  @ApiResponse({ status: 200, type: RebuildPlanResponseDto })
  async rebuildPlan(
    @Param('id') clusterId: string,
    @Query('to') to: string,
  ): Promise<RebuildPlanResponseDto> {
    return this.clusterRebuildService.plan(clusterId, to);
  }

  @Post(':id/rebuild')
  @DataDoor()
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Re-materialise a lost cluster’s applications onto a live one',
    description:
      'Runs the plan first and refuses with 400 if it has any refusal, except the ' +
      'capacity one when `force` is set, so a ' +
      'reason reaches the caller instead of a job. Then, per application: ' +
      're-point the records, put the data back, deploy, re-point the endpoints. ' +
      'Never rolls back — a partial rebuild is an honest state a re-run ' +
      'continues from. Returns an operation to follow.',
  })
  @ApiParam({ name: 'id', description: 'The lost cluster' })
  @ApiBody({ type: RebuildClusterDto })
  @ApiResponse({ status: 202, type: RebuildClusterResponseDto })
  @ApiResponse({ status: 400, description: 'The plan refused' })
  async rebuild(
    @Req() req: Request,
    @Param('id') clusterId: string,
    @Body() dto: RebuildClusterDto,
  ): Promise<RebuildClusterResponseDto> {
    const userId = (req.user as AuthenticatedUser | undefined)?.userId ?? '';
    const operation = await this.clusterRebuildService.start(
      userId,
      clusterId,
      dto.to,
      { includeStopped: dto.includeStopped, force: dto.force },
    );
    return {
      operation_id: operation.id,
      status: 'pending',
      applications: operation.totalSteps,
    };
  }

  @Post(':id/byos-nodes')
  @DataDoor()
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Register a node joined to a BYOS cluster out-of-band',
    description:
      'Records a node that the operator joined via `flui node connect` (the worker ' +
      'bootstrap runs over the operator SSH key — the in-cluster API cannot reach a ' +
      'host that does not yet trust the Flui CA, so the join is operator-driven). No ' +
      'provisioning happens. Idempotent per (cluster, serverName). Returns the node. ' +
      '400 if the cluster is not BYOS (use POST /workers for provisioned providers).',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiBody({ type: RegisterByosNodeDto })
  @ApiResponse({ status: 201, description: 'Node registered' })
  @ApiResponse({ status: 400, description: 'Cluster is not BYOS' })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async registerByosNode(
    @Param('id') clusterId: string,
    @Body() dto: RegisterByosNodeDto,
  ) {
    const node = await this.clustersService.registerByosNode(clusterId, dto);
    return {
      id: node.id,
      serverName: node.serverName,
      nodeType: node.nodeType,
      ipAddress: node.ipAddress,
      privateIp: node.privateIp,
      status: node.status,
      metadata: node.metadata,
      createdAt: node.createdAt,
    };
  }

  @Post(':id/byos-vnet')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Register/ensure the private network (VNet) of a BYOS cluster',
    description:
      'Registers the operator-wired private network as a first-class VNet ' +
      '(no provisioning — register + validate), points the cluster at it ' +
      '(metadata.vnetConfig) and attaches every node whose private IP belongs ' +
      'to the CIDR. Idempotent; also backfills clusters created before VNets ' +
      'existed. Body.ipRange is optional (derived from the cluster when omitted). ' +
      '400 if the cluster is not BYOS.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiBody({ type: EnsureByosVNetDto, required: false })
  @ApiResponse({ status: 201, description: 'VNet ensured' })
  @ApiResponse({ status: 400, description: 'Cluster is not BYOS' })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async ensureByosVNet(
    @Param('id') clusterId: string,
    @Body() dto?: EnsureByosVNetDto,
  ) {
    return this.byosVNetService.ensureClusterVNet(clusterId, {
      ipRange: dto?.ipRange,
    });
  }

  @Post(':id/overlay-enrolment')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Bring an existing cluster onto the management overlay',
    description:
      'Adds the cluster’s management address to its API server certificate. ' +
      'A cluster installed before the overlay existed has no such address in ' +
      'its certificate, so the control cluster can reach it through the tunnel ' +
      'and still be refused at the TLS handshake. K3s only regenerates that ' +
      'certificate when it is missing, so this restarts K3s on a live master — ' +
      'which is why it runs as a tracked operation, refuses unless the tunnel ' +
      'has already handshaken, and restores the master if it does not come ' +
      'back. Nothing is repointed at the new address until it answers there.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiResponse({ status: 201, description: 'Enrolment queued' })
  @ApiResponse({
    status: 400,
    description: 'The overlay is off, or its tunnel has never handshaken',
  })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async enrolClusterOverlay(@Param('id') clusterId: string) {
    const operation =
      await this.apiServerSanService.enrolOverlayAddressAsync(clusterId);
    return {
      operation_id: operation.id,
      status: operation.status,
      management_address: (
        operation.metadata as { managementAddress?: string } | undefined
      )?.managementAddress,
    };
  }

  @Post(':id/byos-master/install-command')
  @DataDoor()
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary:
      'The command that installs the first machine of a cluster on your own server',
    description:
      'For a workload cluster on a server you already own, while it is being created. ' +
      'Returns a one-liner to run as root on that server: it fetches, with a single-use ' +
      'token valid for an hour, the same bootstrap a cloud server receives, and installs ' +
      'in the background. No SSH key or password is ever given to Flui; once the machine ' +
      'trusts the installation CA, Flui reaches it with its own certificates. Each call ' +
      'issues a new token.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID (BYOS, workload)' })
  @ApiResponse({ status: 201, type: ByosMasterInstallCommandDto })
  @ApiResponse({
    status: 400,
    description:
      'Not a BYOS workload cluster, already installed, or the API has no public address',
  })
  async byosMasterInstallCommand(
    @Param('id') clusterId: string,
  ): Promise<ByosMasterInstallCommandDto> {
    return this.byosMasterInstall.issue(clusterId);
  }

  @Public()
  @Get(':id/byos-master/:token')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  @ApiOperation({
    summary: 'Fetch the install script of a BYOS master (single-use token)',
    description:
      'Authenticated by the token in the path. Answers 409, without consuming the ' +
      'token, while the creation has not prepared the bootstrap yet; the command ' +
      'retries. Intended for `curl … | sudo bash`.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiParam({ name: 'token', description: 'Install token' })
  async byosMasterScript(
    @Param('id') clusterId: string,
    @Param('token') token: string,
  ): Promise<string> {
    return this.byosMasterInstall.script(clusterId, token);
  }

  @Post(':id/join-tokens')
  @DataDoor()
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Issue a short-lived worker join token for a BYOS cluster',
    description:
      'Returns an opaque single-use token (~30 min) + a one-liner to run on the new ' +
      'host. The host fetches the join material over TLS, runs the worker bootstrap, ' +
      'self-applies the firewall and registers itself — no SSH key leaves the operator. ' +
      'Also pre-authorises the host firewall so the new node can reach the master.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID (BYOS)' })
  @ApiBody({ type: IssueJoinTokenDto, required: false })
  @ApiResponse({ status: 201, type: IssuedJoinTokenResponseDto })
  @ApiResponse({ status: 400, description: 'Cluster is not BYOS' })
  async issueJoinToken(
    @Param('id') clusterId: string,
    @Body() dto: IssueJoinTokenDto,
  ): Promise<IssuedJoinTokenResponseDto> {
    return this.byosNodeJoinService.issueToken(clusterId, dto ?? {});
  }

  @Public()
  @Get(':id/join/:token')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  @ApiOperation({
    summary: 'Fetch the host-pull join script for a join token (single-use)',
    description:
      'Returns the bash script the new host runs. Authenticated by the token in the ' +
      'path (no bearer). Consumes the token. Intended for `curl … | sudo bash`.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiParam({ name: 'token', description: 'Join token' })
  async getJoinScript(
    @Param('id') clusterId: string,
    @Param('token') token: string,
  ): Promise<string> {
    return this.byosNodeJoinService.buildJoinScript(clusterId, token);
  }

  @Public()
  @Post(':id/join/:token/complete')
  @ApiOperation({
    summary:
      'Register a node that joined via a join token (called by the script)',
    description:
      'Token-authenticated callback the join script makes after the host joins. ' +
      'Records the node so the dashboard lists it and the firewall can enforce on it.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiParam({ name: 'token', description: 'Join token' })
  @ApiBody({ type: CompleteJoinDto })
  async completeJoin(
    @Param('id') clusterId: string,
    @Param('token') token: string,
    @Body() dto: CompleteJoinDto,
  ) {
    return this.byosNodeJoinService.completeJoin(clusterId, token, dto ?? {});
  }

  /*
   * These two reads carry the `clusters` section, which is `cluster:read` —
   * the same gate the cluster menu entry already sits behind, so `viewer`,
   * `operator` and `maintainer` all keep them.
   *
   * The dashboard reaches them from a hand-written HttpClient service rather
   * than the generated client, which is why a search by generated method name
   * finds nothing: `cluster-autoscale.service.ts` calls them from the cluster
   * tabs *and* from the home pulse, which every authenticated person opens. The
   * pulse swallowed the failure (`Promise.allSettled`), so a section here would
   * have silently dropped the pressure badge for anyone without the section —
   * which is why the pulse now asks `canSee('clusters')` before calling at all,
   * and the two halves had to land together.
   */
  @Get('autoscale/defaults')
  @RequireSection('clusters')
  @ApiOperation({
    summary: 'Get global autoscale default thresholds',
    description:
      'Returns the platform-wide default thresholds used when a cluster has no overrides.',
  })
  @ApiResponse({ status: 200, type: AutoscaleDefaultsDto })
  getAutoscaleDefaults(): AutoscaleDefaultsDto {
    return this.clusterAutoscaleService.getDefaults();
  }

  @Get(':id/autoscale/status')
  @RequireSection('clusters')
  @ApiOperation({
    summary: 'Get cluster autoscale status',
    description:
      'Returns autoscaling configuration, current node count, live Prometheus metrics ' +
      'and a warning level (NONE | WARN_NEEDS_AUTOSCALE | DANGER_NEEDS_SCALE).',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiResponse({ status: 200, type: AutoscaleStatusDto })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async getAutoscaleStatus(
    @Param('id') clusterId: string,
  ): Promise<AutoscaleStatusDto> {
    return this.clusterAutoscaleService.getStatus(clusterId);
  }

  /*
   * The same `clusters` section as the two autoscale reads above, and the
   * permission it already implies written out beside it so the credential
   * ceiling can see the route at all. `scale:execute` is deliberately not
   * reused: it guards application scaling, and a key minted to restart an app
   * has no business reading a cluster's fleet.
   */
  @Get(':id/fleet/history')
  @RequireSection('clusters')
  @RequirePermission(IAM_PERMISSION.CLUSTER_READ)
  @ApiOperation({
    summary: 'Get the fleet over time, one series per node shape',
    description:
      'Counts node lifetimes from the billable intervals into a series per ' +
      'server type, with the fleet cost per hour on the same samples. ' +
      'Intervals whose node row no longer exists are counted and reported ' +
      'separately rather than dropped.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiQuery({
    name: 'days',
    required: false,
    description: 'Window length, 1-365, default 30',
  })
  @ApiQuery({
    name: 'stepHours',
    required: false,
    description: 'Sampling step, 1-168, default 24',
  })
  @ApiQuery({
    name: 'hours',
    required: false,
    description:
      'Window length in hours, for a window shorter than a day; wins over days',
  })
  @ApiQuery({
    name: 'stepMinutes',
    required: false,
    description:
      'Sampling step in minutes, for a step shorter than an hour; wins over stepHours',
  })
  @ApiQuery({
    name: 'from',
    required: false,
    description:
      'ISO start of a window with both ends named (with `to`); wins over days and hours',
  })
  @ApiQuery({
    name: 'to',
    required: false,
    description: 'ISO end of that window',
  })
  @ApiResponse({ status: 200, type: FleetHistoryDto })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async getFleetHistory(
    @Param('id') clusterId: string,
    @Query('days') days?: string,
    @Query('stepHours') stepHours?: string,
    @Query('hours') hours?: string,
    @Query('stepMinutes') stepMinutes?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<FleetHistoryDto> {
    return this.fleetHistoryService.getHistory(clusterId, {
      days: parsePositive(days),
      stepHours: parsePositive(stepHours),
      hours: parsePositive(hours),
      stepMinutes: parsePositive(stepMinutes),
      from: dateOrUndefined(from, 'from'),
      to: dateOrUndefined(to, 'to'),
    });
  }

  @Patch(':id/autoscale')
  @RequireSection('infrastructure')
  @ActionCycle({
    action: 'PATCH /infrastructure/clusters/:id/autoscale',
    bind: ['id'],
    sentence: 'change how cluster {id} scales itself',
    estimate: '/infrastructure/clusters/:id/capacity-plan',
    outcome: 'saved',
  })
  @ApiOperation({
    deprecated: true,
    summary: 'Set the node floor and ceiling (deprecated: use scaling groups)',
    description:
      'Sets the floor and ceiling on how many nodes this cluster may hold, counted across ' +
      'every node including the master. Where the cluster has a scaling group the numbers go ' +
      'to it, because that is what enforces them; where it has several, the write is refused. ' +
      'This does not make anything grow on its own — a group with provision "automatic" does. ' +
      'Removed once the cluster columns go.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiBody({ type: UpdateClusterAutoscaleDto })
  @ApiResponse({ status: 200, type: AutoscaleStatusDto })
  @ApiResponse({ status: 400, description: 'Invalid autoscale configuration' })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async updateAutoscale(
    @Param('id') clusterId: string,
    @Body() dto: UpdateClusterAutoscaleDto,
  ): Promise<AutoscaleStatusDto> {
    await this.clusterAutoscaleService.updateAutoscale(clusterId, dto);
    return this.clusterAutoscaleService.getStatus(clusterId);
  }

  @Patch(':id/vnet')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Attach an existing cluster to a VNet/subnet',
    description:
      'Asynchronously attaches all nodes of an existing cluster to the specified VNet/subnet. ' +
      'Returns an operation ID — clients should subscribe via WebSocket namespace /infrastructure ' +
      'with subscribe:operation { operationId } to receive progress events. ' +
      'Fails with 400 if the provider does not support VNet attachment (e.g. Contabo) or if VNet/cluster providers differ. ' +
      'Fails with 409 if the cluster is already attached to a different VNet (detach first).',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiBody({ type: UpdateClusterVNetDto })
  @ApiResponse({ status: 202, type: AttachClusterToVNetResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Invalid request or unsupported provider',
  })
  @ApiResponse({ status: 404, description: 'Cluster or VNet not found' })
  @ApiResponse({
    status: 409,
    description: 'Cluster already attached to a different VNet',
  })
  async attachClusterToVNet(
    @Param('id') clusterId: string,
    @Body() dto: UpdateClusterVNetDto,
  ): Promise<AttachClusterToVNetResponseDto> {
    const operation = await this.clusterVNetService.attachClusterToVNet(
      clusterId,
      dto,
    );
    return {
      operationId: operation.id,
      clusterId,
      status: operation.status.toLowerCase(),
      websocketNamespace: '/infrastructure',
    };
  }

  @Post()
  @RequireSection('infrastructure')
  // No `bind`, and that is an answer rather than an omission: the cluster does
  // not exist yet, so the request cannot state its own edge and is offered only
  // "allow once". A standing permission to create clusters is a standing
  // permission to spend.
  @ActionCycle({
    action: 'POST /infrastructure/clusters',
    sentence: 'create a new cluster at a cloud provider',
    consequence:
      'Servers are bought at the provider and billed from the moment they boot.',
    outcome: 'operation',
  })
  @ApiOperation({
    summary: 'Create a new K3s cluster',
    description:
      'Initiates K3s cluster creation via async queue. Returns operation ID for tracking progress.',
  })
  @ApiBody({ type: CreateClusterDto })
  @ApiResponse({
    status: 202,
    description: 'Cluster creation initiated',
    type: CreateClusterResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid request data' })
  async createCluster(
    @Body() dto: CreateClusterDto,
    @Req() req: Request & { user?: AuthenticatedUser },
  ): Promise<CreateClusterResponseDto> {
    assertWritableClusterMetadata(dto.metadata);
    if (dto.sshKeys?.length || dto.image) await this.assertMayReachNodes(req);
    const operation = await this.clustersService.createCluster(dto);
    return {
      operation_id: operation.id,
      resource_id: operation.resourceId,
      cluster_id: operation.resourceId, // Alias for backward compatibility
      status: 'pending',
      estimated_duration: '3-5 minutes',
      created_at: operation.createdAt,
    };
  }

  /*
   * There is no `POST register` here any more. It had no caller: not the CLI
   * (`flui env create` writes the control-cluster row through its own
   * repository, in process), not the bootstrap scripts, not the dashboard —
   * only the generated Angular client, which nothing calls. Adopting an
   * installation somebody else provisioned goes through `/adoption/*`.
   *
   * A dead route is removed rather than decorated: deciding which permission
   * should guard something nobody calls is an answer to a question nobody
   * asked. `ClustersService.registerCluster` and the two DTOs are now
   * unreferenced too — see decision 37.
   */

  @Get()
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'List all active clusters',
    description:
      'Returns all K3s clusters except those with DELETED status, including their current status and nodes',
  })
  @ApiResponse({
    status: 200,
    description: 'List of clusters',
    type: [ClusterResponseDto],
  })
  async listClusters(): Promise<ClusterResponseDto[]> {
    return this.clustersService.listClusters();
  }

  /*
   * There is no `GET :id/inventory` here. Adoption's inventory lives on
   * `GET /adoption/inventory`, behind AdoptionTokenGuard, and that is the one
   * `flui env adopt` calls. This controller carried a second copy of the same
   * ClusterInventoryDto that nothing called and that could not have served
   * adoption anyway: it read `metadata.endpoint` and `metadata.sshCaEnrolled`,
   * two keys nothing in this repository ever writes.
   */

  @Get(':id')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'Get cluster details',
    description:
      'Returns detailed information about a specific cluster. ' +
      'Use include_real_status=true to get real-time server status from cloud provider.',
  })
  @ApiParam({
    name: 'id',
    description: 'Cluster ID',
    example: 'uuid-cluster-id',
  })
  @ApiQuery({
    name: 'include_real_status',
    required: false,
    type: Boolean,
    description:
      'Include real-time server status from cloud provider (default: false)',
    example: false,
  })
  @ApiResponse({
    status: 200,
    description: 'Cluster details',
    type: ClusterResponseDto,
  })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async getCluster(
    @Param('id') id: string,
    @Query('include_real_status') includeRealStatus?: string,
  ): Promise<ClusterResponseDto> {
    const shouldIncludeRealStatus = includeRealStatus === 'true';
    return this.clustersService.getCluster(id, shouldIncludeRealStatus);
  }

  /*
   * There is no `GET :id/kubeconfig`. A kubeconfig is the key to the whole
   * cluster, and it is deliberately not downloadable by anyone — not even an
   * administrator. It exists for cluster-to-cluster traffic only, which reads it
   * in-process through `ClustersService.getKubeconfig()`.
   */

  @Get(':id/capacity-plan')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Get cluster master capacity & resize candidates',
    description:
      'Returns the master node current allocatable/used/free capacity, the ' +
      'current server type and a sorted list of upgrade/downgrade candidates ' +
      'with monthly cost delta. Used by `flui env capacity` to plan ' +
      '`scale-master` and `storage expand` operations for dedicated apps.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiResponse({ status: 200, type: ClusterCapacityPlanDto })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async getClusterCapacityPlan(
    @Param('id') id: string,
  ): Promise<ClusterCapacityPlanDto> {
    return this.clusterCapacityService.getPlan(id);
  }

  @Get(':id/nodes/:nodeId/scale/preview')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Preview impact of a scale-node operation',
    description:
      'Returns the current server type, affected dedicated workloads, ' +
      'expected downtime and the machine types the node could move to ' +
      '(`candidates`, against its own type) for a vertical scale of the named node. ' +
      'On a cluster across three locations `highAvailability` says why the resize would be refused now ' +
      '(another node being resized, a server down, a copy of a replicated volume behind) and which ' +
      'Postgres primaries are handed over before the node goes down. Use this before POST .../scale.',
  })
  async previewScaleNode(
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
  ) {
    return this.clusterNodeScalingService.previewScaleNode(id, nodeId);
  }

  @Post(':id/nodes/:nodeId/uncordon')
  @RequireSection('infrastructure')
  @ActionCycle({
    action: 'POST /infrastructure/clusters/:id/nodes/:nodeId/uncordon',
    bind: ['id', 'nodeId'],
    sentence: 'make node {nodeId} of cluster {id} schedulable again',
    consequence:
      'Workloads start being placed on that node again, including ones that moved off it.',
    outcome: 'returned',
  })
  @ApiOperation({
    summary: 'Mark a cluster node schedulable again',
    description:
      'Recovery helper. Useful if a scale-node operation interrupted before ' +
      'reaching the uncordon step.',
  })
  async uncordonNode(
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
  ): Promise<{ ok: true }> {
    await this.clusterNodeScalingService.uncordonNode(id, nodeId);
    return { ok: true };
  }

  @Post(':id/nodes/:nodeId/scale')
  @RequireSection('infrastructure')
  // The preview route is the estimate, and it is the one in this file that
  // prices something other than money: it names the dedicated workloads that go
  // down and for how long.
  @ActionCycle({
    action: 'POST /infrastructure/clusters/:id/nodes/:nodeId/scale',
    bind: ['id', 'nodeId'],
    sentence:
      'resize node {nodeId} of cluster {id}, taking it down while it runs',
    estimate: '/infrastructure/clusters/:id/nodes/:nodeId/scale/preview',
    outcome: 'operation',
  })
  @ApiOperation({
    summary:
      'Vertically scale a cluster node (power-off → change_type → power-on)',
    description:
      'Maintenance-window operation, queued: returns the operation to follow. Cordons the node, powers it off, asks the ' +
      'provider to change its server type, powers it back on and waits for ' +
      'k3s to report Ready. Total downtime ~3–5 min. All pods scheduled on ' +
      'the node, dedicated databases included, are unavailable during ' +
      'this window. Snapshot DBs first. Each step checks where the machine already is, so the job resumes after an API restart; ' +
      'a failure once the node is off tries to power it back on. On a cluster across three locations one node is resized at a time, ' +
      'only while every other server is ready and every copy of a replicated volume is up to date, and a Postgres primary on the node is ' +
      'handed over first. `copiesGiB` grows the space for copies of replicated volumes once the node is back.',
  })
  @ApiResponse({
    status: 201,
    description: 'Operation queued',
  })
  async scaleNode(
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
    @Body() body: ScaleNodeDto,
  ) {
    return this.clusterNodeScalingService.scaleNode(id, nodeId, body);
  }

  @Post(':id/storage/expand')
  @RequireSection('infrastructure')
  // A volume never shrinks again, so the sentence says "grow" and the estimate
  // is the current size: approving this without knowing what it is today is
  // approving an unbounded number.
  @ActionCycle({
    action: 'POST /infrastructure/clusters/:id/storage/expand',
    bind: ['id'],
    sentence:
      'grow the shared storage of cluster {id}, which can never shrink back',
    // No estimate: `GET .../storage` reports the storage in use now, which is
    // not what expanding it will cost.
    consequence: 'The cluster volume grows and cannot be shrunk again.',
    outcome: { watch: 'storage-growth' },
  })
  @ApiOperation({
    summary: 'Expand the cluster shared-storage backing volume',
    description:
      'Resizes the Flui-managed Volume on the provider, then runs `resize2fs` ' +
      'over SSH on the master so the new space is usable. Online for ext4 — ' +
      'no downtime expected.',
  })
  async expandSharedVolume(
    @Param('id') id: string,
    @Body() body: ExpandSharedVolumeDto,
  ) {
    return this.clusterNodeScalingService.expandSharedVolume(id, body);
  }

  @Get(':id/storage')
  @RequireSection('clusters')
  @ApiOperation({
    summary: 'Get cluster shared-storage status',
    description:
      'Returns the configuration and live runtime status of the Flui shared storage layer ' +
      '(NFS+fscache, see scaling doc §14): backing Volume, NFS export, and PVC summary.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiResponse({ status: 200, type: ClusterStorageStatusDto })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async getClusterStorage(
    @Param('id') id: string,
  ): Promise<ClusterStorageStatusDto> {
    return this.clusterStorageService.getStatus(id);
  }

  @Get(':id/storage/disks')
  @RequireSection('clusters')
  @ApiOperation({
    summary: 'How much room is left on each node',
    description:
      'For each node, its own disk (`disk`), where databases and data kept on the node live, and the space set aside for copies of replicated volumes (`copies`, null on a node that holds none), each as total and free GiB. ' +
      '`warnings` names a node running short, under 15% free or a few GiB: a full disk stops what is kept on it from growing, and a full space for copies refuses new or larger replicated volumes. Read from the nodes as they are now.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async getNodeDisks(@Param('id') id: string) {
    return this.nodeDisksService.view(id);
  }

  @Get(':id/storage/usage')
  @RequireSection('clusters')
  @ApiOperation({
    summary: 'Measure how much disk each application and tenancy really uses',
    description:
      'Kubernetes cannot answer this: on local-path storage a volume is a folder on a ' +
      'shared filesystem, so the per-volume metric reports the whole machine and every ' +
      'volume reads the same. This measures the folders on every node instead — both the ' +
      "node's own disk (dedicated apps) and the shared volume — and attributes each one to " +
      'its tenancy. It runs a short-lived job per node, so it takes a few seconds.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async getClusterStorageUsage(@Param('id') id: string) {
    return this.clusterStorageUsageService.measure(id);
  }

  @Get(':id/nodes')
  @ApiOperation({
    summary: 'Get cluster nodes',
    description:
      'Returns all nodes in the cluster, each with the shape it actually is: ' +
      'provider, region, serverType and hourlyPriceEur. The last three are null ' +
      'where the provider records no such thing — a BYOS machine is the ' +
      "operator's own, so a null price means no price is known, never free. " +
      'takesNewApps is read from the cluster (a taint or a cordon refuses new apps; on a control cluster with workers that is master protection); null when the cluster could not be asked. ' +
      'architecture is the CPU architecture the node reports (x86 or arm); null when the cluster could not be asked or the node does not say.',
  })
  @ApiParam({
    name: 'id',
    description: 'Cluster ID',
  })
  @ApiResponse({
    status: 200,
    description: 'List of cluster nodes',
  })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async getClusterNodes(@Param('id') id: string, @Req() req: Request) {
    await this.assertReadsSomeCluster(
      req.user as AuthenticatedUser | undefined,
    );
    const [nodes, live] = await Promise.all([
      this.clustersService.getClusterNodes(id),
      this.clustersService.liveNodeFacts(id),
    ]);
    return nodes.map((n) => ({
      id: n.id,
      serverName: n.serverName,
      nodeType: n.nodeType,
      ipAddress: n.ipAddress,
      status: n.status,
      providerResourceId: n.providerResourceId,
      provider: n.provider,
      region: n.region ?? null,
      serverType: n.serverType ?? null,
      hourlyPriceEur: n.hourlyPriceEur ?? null,
      takesNewApps: live?.get(n.serverName)?.takesNewApps ?? null,
      architecture: live?.get(n.serverName)?.architecture ?? null,
      createdAt: n.createdAt,
      metadata: n.metadata,
    }));
  }

  @Get(':id/billing')
  @RequireSection('clusters')
  @ApiOperation({
    summary: 'Get cluster billing information',
    description:
      'Returns billing information for a specific cluster including per-node cost breakdown, ' +
      'traffic consumption, and current billing period costs calculated from real-time provider pricing.',
  })
  @ApiParam({
    name: 'id',
    description: 'Cluster ID',
  })
  @ApiResponse({
    status: 200,
    description: 'Cluster billing information',
    type: ClusterBillingResponseDto,
  })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  @ApiResponse({
    status: 400,
    description: 'Billing not supported for this provider',
  })
  async getClusterBilling(
    @Param('id') id: string,
  ): Promise<ClusterBillingResponseDto> {
    return this.clusterBillingService.getClusterBilling(id);
  }

  @Patch(':id/metadata')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Update cluster metadata',
    description:
      'Merges new metadata with existing cluster metadata. ' +
      'Only the BYOS SSH target (`byos`) is writable; other keys are refused with 400.',
  })
  @ApiParam({
    name: 'id',
    description: 'Cluster ID',
    example: 'uuid-cluster-id',
  })
  @ApiBody({ type: UpdateClusterMetadataDto })
  @ApiResponse({
    status: 200,
    description: 'Cluster metadata updated successfully',
    type: ClusterResponseDto,
  })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async updateClusterMetadata(
    @Param('id') clusterId: string,
    @Body() dto: UpdateClusterMetadataDto,
  ): Promise<ClusterResponseDto> {
    assertWritableClusterMetadata(dto.metadata);
    return this.clustersService.updateClusterMetadata(clusterId, dto.metadata);
  }

  @Patch(':clusterId/nodes/:nodeId/metadata')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_MANAGE)
  @ApiOperation({
    summary: 'Update node metadata',
    description: 'Merges new metadata with existing node metadata.',
  })
  @ApiParam({
    name: 'clusterId',
    description: 'Cluster ID',
    example: 'uuid-cluster-id',
  })
  @ApiParam({
    name: 'nodeId',
    description: 'Node ID',
    example: 'uuid-node-id',
  })
  @ApiBody({ type: UpdateNodeMetadataDto })
  @ApiResponse({
    status: 200,
    description: 'Node metadata updated successfully',
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        serverName: { type: 'string' },
        nodeType: { type: 'string', enum: ['master', 'worker'] },
        ipAddress: { type: 'string' },
        status: { type: 'string' },
        metadata: { type: 'object' },
        createdAt: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse({ status: 404, description: 'Cluster or node not found' })
  async updateNodeMetadata(
    @Param('clusterId') clusterId: string,
    @Param('nodeId') nodeId: string,
    @Body() dto: UpdateNodeMetadataDto,
  ) {
    assertWritableNodeMetadata(dto.metadata);
    const node = await this.clustersService.updateNodeMetadata(
      clusterId,
      nodeId,
      dto.metadata,
    );
    return {
      id: node.id,
      serverName: node.serverName,
      nodeType: node.nodeType,
      ipAddress: node.ipAddress,
      status: node.status,
      metadata: node.metadata,
      createdAt: node.createdAt,
    };
  }

  // The section says *which area*; `cluster:destroy` says *how deep*, and
  // deleting a cluster is the most destructive act Flui has. `stop`/`start`
  // deliberately do not carry it: they are reversible, and a name that says
  // "destroy" over a reversible action is a name that lies.
  @Delete(':id')
  @RequireSection('infrastructure')
  @RequirePermission(IAM_PERMISSION.CLUSTER_DESTROY)
  @ApiOperation({
    summary: 'Delete a cluster',
    description:
      'Deletes the servers, disks, keys and firewall of the cluster at the cloud provider, then the cluster. ' +
      'A server already gone from the provider counts as deleted; one Flui did not create is never deleted. ' +
      'When something cannot be deleted the cluster stays as `deletion_failed`, with the reason, and can be deleted again.',
  })
  @ApiParam({
    name: 'id',
    description: 'Cluster ID',
    example: 'uuid-cluster-id',
  })
  @ApiQuery({
    name: 'removeAnyway',
    required: false,
    type: Boolean,
    description:
      'Remove the cluster from Flui even if something stays at the provider; the operation then lists it in `metadata.leftAtProvider`. ' +
      'Only for a cluster in `deletion_failed`: any other is refused.',
    example: false,
  })
  @ApiResponse({
    status: 202,
    description: 'Cluster deletion queued',
    schema: {
      type: 'object',
      properties: {
        operation_id: { type: 'string' },
        status: { type: 'string' },
        estimated_duration: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  @ApiResponse({
    status: 400,
    description:
      'Cluster already deleting or deleted, or `removeAnyway` on one whose deletion has not failed',
  })
  async deleteCluster(
    @Param('id') id: string,
    @Query('removeAnyway') removeAnyway?: string,
  ): Promise<{
    operation_id: string;
    status: string;
    estimated_duration: string;
  }> {
    const operation = await this.clustersService.deleteCluster(
      id,
      removeAnyway === 'true' || removeAnyway === '1',
    );

    return {
      operation_id: operation.id,
      status: operation.status,
      estimated_duration: operation.metadata?.estimatedDurationInSeconds
        ? `${Math.round(operation.metadata.estimatedDurationInSeconds / 60)} minutes`
        : '5-10 minutes',
    };
  }

  /**
   * Get firewall for a cluster
   */
  @Get(':id/firewall')
  @RequireSection('firewall')
  @ApiOperation({
    summary: 'Get cluster firewall',
    description: 'Retrieve the firewall configuration for a specific cluster',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiResponse({
    status: 200,
    description: 'Cluster firewall details',
    type: ProviderFirewallDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Cluster or firewall not found',
  })
  async getClusterFirewall(
    @Param('id') clusterId: string,
  ): Promise<ProviderFirewallDto> {
    const cluster = await this.clustersService.getCluster(clusterId);
    return this.firewallsService.describeClusterFirewall(
      clusterId,
      cluster.provider as CloudProvider,
    );
  }

  @Post(':id/reconcile-tags')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Reconcile tags and optionally firewalls for registered cluster',
    description:
      'Finds registered cluster nodes on the cloud provider and applies proper Flui tags. ' +
      'By default, also reconciles firewall attachments by discovering existing firewalls and creating attachment records. ' +
      'This is useful for clusters registered without automatic tagging or for fixing inconsistencies. ' +
      'The operation will find servers by name or IP address, update their providerResourceId if needed, ' +
      'apply all required Flui labels (flui-cluster-id, flui-node-id, managed-by, etc.), ' +
      'and optionally discover and link existing firewalls to templates. ' +
      'Set includeFirewalls=false to skip firewall reconciliation.',
  })
  @ApiParam({
    name: 'id',
    description: 'Cluster ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @ApiBody({ type: ReconcileTagsDto })
  @ApiResponse({
    status: 200,
    description: 'Tag reconciliation completed',
    type: ReconcileTagsResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Cluster not found',
  })
  async reconcileClusterTags(
    @Param('id') clusterId: string,
    @Body() dto: ReconcileTagsDto,
  ): Promise<ReconcileTagsResponseDto> {
    return this.clustersService.reconcileClusterTags(
      clusterId,
      dto.force || false,
      dto.includeFirewalls !== false, // Default to true
    );
  }

  @Post(':id/reconcile-firewalls')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Reconcile firewall attachments for registered cluster',
    description:
      'Discovers existing firewalls on the cloud provider and creates firewall attachment records in the database. ' +
      'This makes registered cluster firewalls visible in the firewall-attachments endpoint. ' +
      'Optionally matches discovered firewalls to existing templates by comparing rules. ' +
      'Useful for clusters registered via CLI or external tools where firewall attachments were not created.',
  })
  @ApiParam({
    name: 'id',
    description: 'Cluster ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @ApiBody({ type: ReconcileFirewallsDto })
  @ApiResponse({
    status: 200,
    description: 'Firewall reconciliation completed',
    type: ReconcileFirewallsResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Cluster not found',
  })
  async reconcileClusterFirewalls(
    @Param('id') clusterId: string,
    @Body() dto: ReconcileFirewallsDto,
  ): Promise<ReconcileFirewallsResponseDto> {
    return this.clustersService.reconcileClusterFirewalls(clusterId, {
      force: dto.force || false,
      autoMatchTemplates: dto.autoMatchTemplates !== false, // Default to true
    });
  }

  @Post(':id/stop')
  @RequireSection('infrastructure')
  // Reversible, and still the widest blast radius in this file: everything on
  // the cluster goes dark. The estimate is the bill, because saving it is the
  // only reason anybody does this.
  @ActionCycle({
    action: 'POST /infrastructure/clusters/:id/stop',
    bind: ['id'],
    sentence:
      'power off every server of cluster {id}, taking everything on it offline',
    // No estimate: `GET .../billing` is the current period's spend, and what
    // this action changes about the bill depends on the provider — some keep
    // charging for a stopped server. Saying "it has a price you cannot see"
    // was the wrong half of that.
    consequence:
      'Every application on the cluster stops answering until somebody powers it back on.',
    outcome: 'operation',
  })
  @ApiOperation({
    summary: 'Stop all cluster servers (async)',
    description:
      'Initiates asynchronous power-off of all servers in the cluster while preserving data. ' +
      'Returns an operation ID for tracking. All data (volumes, configurations) is preserved. ' +
      'Whether a stopped server is still charged depends on the provider: `cost_while_stopped` in the operation says it. ' +
      'Expected duration: 2-5 minutes.',
  })
  @ApiParam({
    name: 'id',
    description: 'Cluster ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @ApiResponse({
    status: 202,
    description: 'Cluster stop operation queued',
    type: ClusterPowerOperationResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Cluster not found',
  })
  @ApiResponse({
    status: 400,
    description:
      'Invalid request (e.g., cluster has no nodes, provider does not support power management)',
  })
  async stopCluster(
    @Param('id') clusterId: string,
  ): Promise<ClusterPowerOperationResponseDto> {
    return this.clustersService.stopCluster(clusterId);
  }

  @Post(':id/start')
  @RequireSection('infrastructure')
  @ActionCycle({
    action: 'POST /infrastructure/clusters/:id/start',
    bind: ['id'],
    sentence: 'power the servers of cluster {id} back on',
    // No estimate, for the same reason as powering off.
    consequence:
      'The servers boot and start being charged again; applications come back as their nodes rejoin.',
    outcome: 'operation',
  })
  @ApiOperation({
    summary: 'Start all cluster servers (async)',
    description:
      'Initiates asynchronous power-on of all servers in the cluster that were previously stopped. ' +
      'Returns an operation ID for tracking. Servers may take 2-5 minutes to boot and become fully operational. ' +
      'Expected duration: 2-5 minutes.',
  })
  @ApiParam({
    name: 'id',
    description: 'Cluster ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @ApiResponse({
    status: 202,
    description: 'Cluster start operation queued',
    type: ClusterPowerOperationResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Cluster not found',
  })
  @ApiResponse({
    status: 400,
    description:
      'Invalid request (e.g., cluster has no nodes, provider does not support power management)',
  })
  async startCluster(
    @Param('id') clusterId: string,
  ): Promise<ClusterPowerOperationResponseDto> {
    return this.clustersService.startCluster(clusterId);
  }

  @Post(':id/reconcile-status')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Reconcile cluster status with real provider state',
    description:
      'Checks the real-time status of all cluster servers on the cloud provider and ' +
      'updates the cluster status in the database to match reality. ' +
      'This is useful when servers are stopped/started manually outside of Flui. ' +
      'With autoFix=true, will also align server states to match the desired cluster status.',
  })
  @ApiParam({
    name: 'id',
    description: 'Cluster ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @ApiBody({
    type: ReconcileStatusDto,
    required: false,
    description: 'Optional configuration for reconciliation',
  })
  @ApiResponse({
    status: 200,
    description: 'Status reconciliation completed',
    type: ReconcileStatusResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Cluster not found',
  })
  @ApiResponse({
    status: 400,
    description:
      'Invalid request (e.g., cluster has no nodes, provider does not support power management)',
  })
  async reconcileClusterStatus(
    @Param('id') clusterId: string,
    @Body() dto?: ReconcileStatusDto,
  ): Promise<ReconcileStatusResponseDto> {
    return this.clustersService.reconcileClusterStatus(
      clusterId,
      dto?.autoFix || false,
    );
  }

  @Post(':id/refresh-grafana')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Refresh Grafana datasources after IP change',
    description:
      'Manually refresh Grafana datasources for a workload cluster. ' +
      'Useful when cluster IP changes after stop/start or node recreation. ' +
      'This endpoint removes and re-adds the cluster datasources in Grafana with updated IPs.',
  })
  @ApiParam({
    name: 'id',
    description: 'Cluster ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @ApiResponse({
    status: 200,
    description: 'Grafana datasources refreshed successfully',
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string', example: 'Grafana datasources refreshed' },
        clusterId: { type: 'string' },
        clusterName: { type: 'string' },
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Cluster not found',
  })
  @ApiResponse({
    status: 400,
    description: 'Cluster is not a workload cluster or operation failed',
  })
  async refreshGrafanaDatasources(
    @Param('id') clusterId: string,
  ): Promise<{ message: string; clusterId: string; clusterName: string }> {
    // Get cluster details
    const clusterDto = await this.clustersService.getCluster(clusterId);

    // Validate cluster type
    if (clusterDto.clusterType !== ClusterType.WORKLOAD) {
      throw new Error(
        `Cluster ${clusterDto.name} is not a workload cluster (type: ${clusterDto.clusterType}). ` +
          'Only workload clusters can have datasources refreshed.',
      );
    }

    // Validate cluster is READY (status is lowercase in DTO)
    if (clusterDto.status !== 'ready') {
      throw new Error(
        `Cluster ${clusterDto.name} is not ready (status: ${clusterDto.status}). ` +
          'Cluster must be in READY status to refresh Grafana datasources.',
      );
    }

    // Get full cluster entity for service call
    const cluster = await this.clustersService['clusterRepository'].findOne({
      where: { id: clusterId },
    });

    if (!cluster) {
      throw new Error(`Cluster ${clusterId} not found`);
    }

    // Remove old datasources
    await this.grafanaDatasourceService.removeClusterDatasources(clusterId);

    // Add datasources with current IPs
    await this.grafanaDatasourceService.addClusterDatasources(cluster);

    return {
      message: 'Grafana datasources refreshed successfully',
      clusterId: cluster.id,
      clusterName: cluster.name,
    };
  }

  @Get(':id/resource-availability')
  @RequirePermission(IAM_PERMISSION.APP_READ)
  @ApiOperation({
    summary: 'Check cluster resource availability',
    description:
      'Checks if the cluster has sufficient CPU and memory to deploy a new application. ' +
      'Uses live K8s node allocatable data with a 10% safety margin. ' +
      'Pass either a profile name or custom cpuRequest/memoryRequest values.',
  })
  @ApiParam({ name: 'id', description: 'Cluster ID' })
  @ApiQuery({
    name: 'profile',
    required: false,
    description:
      'Resource profile name (nano | small | medium | large | xlarge)',
    example: 'medium',
  })
  @ApiQuery({
    name: 'cpuRequest',
    required: false,
    description:
      'Custom CPU request in millicores (e.g. 300 for 300m). Used when profile is not specified.',
    example: 300,
  })
  @ApiQuery({
    name: 'memoryRequest',
    required: false,
    description:
      'Custom memory request in Mi (e.g. 512 for 512Mi). Used when profile is not specified.',
    example: 512,
  })
  @ApiQuery({
    name: 'replicas',
    required: false,
    type: Number,
    description: 'Number of replicas (default: 1)',
    example: 1,
  })
  @ApiResponse({ status: 200, type: ResourceAvailabilityResponseDto })
  @ApiResponse({ status: 404, description: 'Cluster not found' })
  async checkResourceAvailability(
    @Param('id') clusterId: string,
    @Query('profile') profile?: string,
    @Query('cpuRequest') cpuRequest?: string,
    @Query('memoryRequest') memoryRequest?: string,
    @Query('replicas') replicas?: string,
  ): Promise<ResourceAvailabilityResponseDto> {
    const replicaCount = Math.max(Number.parseInt(replicas || '1', 10) || 1, 1);

    let cpuMc: number;
    let memMi: number;
    let profileName: string | null = null;

    if (profile) {
      const allProfiles = this.resourceProfilesService.getProfiles().profiles;
      const resolved = allProfiles.find((p) => p.name === profile);
      if (resolved) {
        cpuMc = this.kubernetesService.parseCpu(resolved.cpu.request);
        memMi = this.kubernetesService.parseMemory(resolved.memory.request);
        profileName = resolved.name;
      } else {
        // Unknown profile — fall back to default
        const def = this.resourceProfilesService.resolveResources(
          this.resourceProfilesService.getDefaultProfileName(),
        );
        cpuMc = this.kubernetesService.parseCpu(def.cpu.request);
        memMi = this.kubernetesService.parseMemory(def.memory.request);
        profileName = def.name;
      }
    } else {
      cpuMc = Number.parseInt(cpuRequest || '100', 10) || 100;
      memMi = Number.parseInt(memoryRequest || '128', 10) || 128;
    }

    return this.clustersService.checkResourceAvailability(
      clusterId,
      cpuMc,
      memMi,
      replicaCount,
      profileName,
    );
  }

  @Get(':id/build-resources')
  @RequireSection('infrastructure')
  @ApiOperation({
    summary: 'Check cluster resource availability for a build job',
    description:
      'Returns whether the cluster has enough resources to run a build job. ' +
      'status: ok | autoscaling_required | insufficient',
  })
  @ApiResponse({ status: 200, type: BuildResourcesResponseDto })
  async getBuildResources(
    @Param('id') clusterId: string,
  ): Promise<BuildResourcesResponseDto> {
    return this.clustersService.getBuildResources(clusterId);
  }

  private async assertMayReachNodes(req: {
    user?: AuthenticatedUser;
  }): Promise<void> {
    noteDataAccess(req);
    const user = req.user;
    if (
      !user ||
      ceilingWithholds(user, IAM_PERMISSION.DATA_ACCESS) ||
      !(await holdsEverywhere(
        this.policy,
        principalFromUser(user),
        IAM_PERMISSION.DATA_ACCESS,
      ))
    ) {
      throw new ForbiddenException(CLUSTER_ACCESS_NEEDS_DATA_ACCESS);
    }
  }

  /**
   * The nodes read answers the deploy wizard (`app:read`) and the cluster
   * tools of an agent key (`cluster:read`); the guard takes one permission, so
   * either is asked here. A person with no role holds neither.
   */
  private async assertReadsSomeCluster(
    user: AuthenticatedUser | undefined,
  ): Promise<void> {
    const wanted = [
      IAM_PERMISSION.APP_READ,
      IAM_PERMISSION.CLUSTER_READ,
    ].filter((p) => !ceilingWithholds(user, p));
    if (user && wanted.length) {
      const access = await this.policy.resolveAccess(principalFromUser(user));
      const holds = (p: string) =>
        access.isAdmin ||
        access.globalPermissions.has(p) ||
        access.scopedGrants.some((g) => g.permissions.has(p));
      if (wanted.some(holds)) return;
    }
    throw new ForbiddenException(
      'Reading the nodes of a cluster needs app:read or cluster:read',
    );
  }
}

/** Undefined rather than NaN for anything unparseable, so a typo falls back to the default. */
function parsePositive(raw?: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function dateOrUndefined(
  raw: string | undefined,
  name: string,
): Date | undefined {
  if (!raw) return undefined;
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) {
    throw new BadRequestException(`${name} is not a date: ${raw}`);
  }
  return at;
}
