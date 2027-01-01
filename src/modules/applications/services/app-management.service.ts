import {
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
  BadRequestException,
  ConflictException,
  HttpException,
  Optional,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  applicationAvailability,
  refusalOf,
} from '../utils/app-availability.util';
import * as k8s from '@kubernetes/client-node';
import {
  podRequest,
  waitsForRoom,
} from '../../infrastructure/clusters/services/unschedulable-pods.service';
import { ScalingEngineService } from '../../infrastructure/scaling/engine/scaling-engine.service';
import { ScalingGroupService } from '../../infrastructure/scaling/services/scaling-group.service';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import {
  KubernetesService,
  WorkloadCondition,
} from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { describeQuotaRefusal } from '../../shared/utils/quota-refusal.util';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { AppRevisionsRepository } from '../repositories/app-revisions.repository';
import { AppResourcesRepository } from '../repositories/app-resources.repository';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationResources } from '../interfaces/source-config.interface';
import {
  ResourcePair,
  ResourceQuantityError,
  limitBelowRequest,
  normalizeResourcePair,
} from '../../shared/utils/resource-quantity.util';
import { AppEventType, AppEventActorType } from '../enums/app-event-type.enum';
import { ApplicationStatus } from '../enums/application-status.enum';
import {
  AppRuntimeResponseDto,
  ContainerRuntimeDetailDto,
  RoomWaitDto,
  PodPlacementDto,
  ContainerResourcesDto,
  UpdateResourcesDto,
  UpdateReplicasDto,
} from '../dto/app-management.dto';
import { ApplicationEventsGateway } from '../gateway/application-events.gateway';
import { RolloutSection } from '../dto/application-events.dto';
import { InboxBellService } from '../../inbox/inbox-bell.service';
import {
  currentCommandId,
  currentUserId,
} from '../../auth/utils/actor-context';
import { rolloutNotes } from '../utils/rollout-note';
import { AppOperationRunner } from './app-operation-runner.service';
import { OperationType } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import {
  ENV_HASH_ANNOTATION,
  envChanges,
  envHashOf,
  restartEnvOf,
} from '../utils/env-hash.util';
import {
  containersToRestart,
  envSourcesOf,
  keyHeld,
} from '../utils/restart-env.util';
import { renderedEnvOf } from '../utils/restore-keys-env';
import {
  PREVIOUS_VOLUME_LABEL,
  StatefulSetVolumeSwapService,
} from './statefulset-volume-swap.service';
import { systemReplicasRefusal } from '../schedulers/platform-api-sizing';
import { fixedCountRefusal, startingCount } from '../utils/autoscaled-replicas';
import { commandMark } from '../../action-cycle/commands/workload-watch';
import { databaseHaServes } from '../../postgres-ha/postgres-ha.types';
import {
  CNPG_API_VERSION,
  CNPG_PRIMARY_UPDATE_METHOD,
} from '../../postgres-ha/postgres-ha.constants';
import {
  CNPG_RESTART_ANNOTATION,
  databaseHaReplicasRefusal,
  databaseHaResizeRefusal,
  haResourceBase,
  mergedResources,
} from '../utils/database-ha-edits.core';
import { assertMayStart } from '../../stacks/release-hold';

/** Rollout poll interval (ms) */
const ROLLOUT_POLL_INTERVAL_MS = 3000;
/** Maximum time to wait for a rollout to complete (ms) */
const ROLLOUT_TIMEOUT_MS = 5 * 60 * 1000;
const ROOM_WAIT_POLL_MS = 15_000;
const ROOM_WAIT_MAX_MS = 6 * 60 * 60 * 1000;

@Injectable()
export class AppManagementService {
  private readonly logger = new Logger(AppManagementService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepository: Repository<ClusterEntity>,
    private readonly applicationsRepository: ApplicationsRepository,
    private readonly appRevisionsRepository: AppRevisionsRepository,
    private readonly appResourcesRepository: AppResourcesRepository,
    private readonly kubernetesService: KubernetesService,
    private readonly encryptionService: EncryptionService,
    private readonly gateway: ApplicationEventsGateway,
    private readonly runner: AppOperationRunner,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional()
    private readonly statefulSetVolumeSwap?: StatefulSetVolumeSwapService,
  ) {}

  // ── Public API ─────────────────────────────────────────────────────────────

  async getRuntimeStatus(appId: string): Promise<AppRuntimeResponseDto> {
    const { app, kubeconfig } = await this.resolveAppAndKubeconfig(appId);
    return this.buildRuntimeResponse(app, kubeconfig);
  }

  async updateResources(
    appId: string,
    dto: UpdateResourcesDto,
    context?: {
      actor?: { id?: string; name?: string };
      reason?: string;
      proposal?: string[];
    },
  ): Promise<AppRuntimeResponseDto> {
    const { app, kubeconfig } = await this.resolveAppAndKubeconfig(appId);
    const resizeRefused = databaseHaResizeRefusal(app.databaseHa);
    if (resizeRefused) throw new ConflictException(resizeRefused);
    if (databaseHaServes(app.databaseHa)) {
      return this.updateHaResources(
        app,
        kubeconfig,
        this.normalizedResources(dto),
        context,
      );
    }
    const {
      kind,
      name: deploymentName,
      resource: deployment,
    } = await this.getWorkloadOrThrow(app, kubeconfig);

    const containers: any[] = deployment.spec?.template?.spec?.containers ?? [];

    const targetIndex = dto.containerName
      ? containers.findIndex((c) => c.name === dto.containerName)
      : 0;

    if (targetIndex === -1) {
      throw new NotFoundException(
        `Container "${dto.containerName}" not found in deployment "${deploymentName}"`,
      );
    }
    if (containers.length === 0) {
      throw new UnprocessableEntityException(
        `Deployment "${deploymentName}" has no containers`,
      );
    }

    const container = containers[targetIndex];
    container.resources = container.resources ?? {};
    dto = this.normalizedResources(dto);

    if (dto.requests) {
      container.resources.requests = {
        ...container.resources.requests,
        ...(dto.requests.cpu !== undefined && { cpu: dto.requests.cpu }),
        ...(dto.requests.memory !== undefined && {
          memory: dto.requests.memory,
        }),
      };
    }

    if (dto.limits) {
      container.resources.limits = {
        ...container.resources.limits,
        ...(dto.limits.cpu !== undefined && { cpu: dto.limits.cpu }),
        ...(dto.limits.memory !== undefined && { memory: dto.limits.memory }),
      };
    }

    const healed = healedResources(container.resources);
    if (healed) container.resources = { ...container.resources, ...healed };
    const belowRequest = limitBelowRequest(healed ?? {});
    if (belowRequest) throw new BadRequestException(belowRequest);

    // Capture before state for audit
    const beforeResources = app.resources;

    await this.kubernetesService.patchWorkloadContainerResources(
      kubeconfig,
      kind,
      app.k8sNamespace,
      deploymentName,
      container.name,
      container.resources,
    );
    this.logger.log(
      `Updated resources for container "${container.name}" in ${kind} "${deploymentName}"`,
    );

    await this.recordResources(app, dto, beforeResources, context);

    // Fire-and-forget: track the rollout until all pods are ready
    this.watchRollout(
      app,
      kubeconfig,
      'update-resources',
      RolloutSection.RESOURCES,
      true,
    );

    return this.buildRuntimeResponse(app, kubeconfig);
  }

  /**
   * A highly available database takes new resources on its cluster, which
   * restarts the instances one at a time with the primary last. The single
   * instance at zero takes them too, so the way back runs with them.
   */
  private async updateHaResources(
    app: ApplicationEntity,
    kubeconfig: string,
    dto: UpdateResourcesDto,
    context?: {
      actor?: { id?: string; name?: string };
      reason?: string;
      proposal?: string[];
    },
  ): Promise<AppRuntimeResponseDto> {
    const name = app.databaseHa!.cluster;
    const cluster = await this.kubernetesService.readObject(
      kubeconfig,
      CNPG_API_VERSION,
      'Cluster',
      name,
      app.k8sNamespace,
    );
    if (!cluster) {
      throw new NotFoundException(
        `The highly available cluster ${name} of this database is not there`,
      );
    }
    const single = await this.getWorkloadOrThrow(app, kubeconfig);
    const container = single.resource.spec?.template?.spec?.containers?.[0];
    const merged = mergedResources(
      haResourceBase(cluster.spec?.resources, container?.resources),
      dto,
    );
    const healed = healedResources(merged);
    const resources = healed ? { ...merged, ...healed } : merged;
    const belowRequest = limitBelowRequest(healed ?? {});
    if (belowRequest) throw new BadRequestException(belowRequest);
    await this.kubernetesService.mergePatchObject(kubeconfig, {
      apiVersion: CNPG_API_VERSION,
      kind: 'Cluster',
      metadata: { name, namespace: app.k8sNamespace },
      spec: { resources, primaryUpdateMethod: CNPG_PRIMARY_UPDATE_METHOD },
    });
    if (container) {
      await this.kubernetesService.patchWorkloadContainerResources(
        kubeconfig,
        single.kind,
        app.k8sNamespace,
        single.name,
        container.name,
        resources,
      );
    }
    this.logger.log(
      `Updated resources of the highly available cluster ${name} in ${app.k8sNamespace}`,
    );
    await this.recordResources(app, dto, app.resources, context);
    return this.buildRuntimeResponse(app, kubeconfig);
  }

  /** Keeps the stored resources on the live ones, and says who changed them. */
  private async recordResources(
    app: ApplicationEntity,
    dto: UpdateResourcesDto,
    before: ApplicationResources | undefined,
    context?: {
      actor?: { id?: string; name?: string };
      reason?: string;
      proposal?: string[];
    },
  ): Promise<void> {
    const merged = this.buildEntityResources(dto, app.resources);
    await this.applicationsRepository.update(app.id, { resources: merged });
    await this.appRevisionsRepository.createAuditEvent({
      applicationId: app.id,
      eventType: AppEventType.RESOURCE_UPDATE,
      actor: context?.actor
        ? { type: AppEventActorType.USER, ...context.actor }
        : { type: AppEventActorType.API },
      changeMetadata: {
        before: before ?? {},
        after: merged,
        containerName: dto.containerName ?? null,
        ...(context?.reason ? { reason: context.reason } : {}),
        ...(context?.proposal ? { proposal: context.proposal } : {}),
      },
    });
  }

  async applyReplicas(
    appId: string,
    replicas: number,
    /** Asked by what makes or wakes the copy of a stack this is part of. */
    byCopy = false,
  ): Promise<{ app: ApplicationEntity; kubeconfig: string; previous: number }> {
    const { app, kubeconfig } = await this.resolveAppAndKubeconfig(appId);
    const haRefused = databaseHaReplicasRefusal(app.databaseHa);
    if (haRefused) throw new ConflictException(haRefused);
    const refused = systemReplicasRefusal(app, replicas);
    if (refused) throw new BadRequestException(refused);
    if (replicas && !byCopy) {
      await assertMayStart(this.clusterRepository.manager, app);
    }
    const { kind, name: deploymentName } = await this.getWorkloadOrThrow(
      app,
      kubeconfig,
    );

    const previous = app.replicas;

    await this.holdQueueScaling(app, kubeconfig, replicas === 0);
    await this.kubernetesService.scaleWorkload(
      kubeconfig,
      kind,
      app.k8sNamespace,
      deploymentName,
      replicas,
    );
    this.logger.log(
      `Scaled ${kind} "${deploymentName}" to ${replicas} replica(s)`,
    );

    await this.applicationsRepository.update(appId, { replicas });

    return { app, kubeconfig, previous };
  }

  /** A queue would start a stopped application again with its next message. */
  private async holdQueueScaling(
    app: ApplicationEntity,
    kubeconfig: string,
    stopped: boolean,
  ): Promise<void> {
    if (!app.scaling?.enabled || !app.scaling.queue) return;
    await this.kubernetesService.mergePatchObject(kubeconfig, {
      apiVersion: 'keda.sh/v1alpha1',
      kind: 'ScaledObject',
      metadata: {
        name: `${app.slug}-queue`,
        namespace: app.k8sNamespace,
        annotations: {
          'autoscaling.keda.sh/paused-replicas': stopped ? '0' : null,
        },
      },
    });
  }

  async updateReplicas(
    appId: string,
    dto: UpdateReplicasDto,
  ): Promise<AppRuntimeResponseDto> {
    if (dto.replicas > 0) {
      const current = await this.applicationsRepository.findById(appId);
      const refused = current && fixedCountRefusal(current);
      if (refused) throw new ConflictException(refused);
    }
    const {
      app,
      kubeconfig,
      previous: previousReplicas,
    } = await this.applyReplicas(appId, dto.replicas);

    // Audit event
    await this.appRevisionsRepository.createAuditEvent({
      applicationId: appId,
      eventType: AppEventType.SCALE,
      actor: { type: AppEventActorType.API },
      changeMetadata: {
        before: { replicas: previousReplicas },
        after: { replicas: dto.replicas },
      },
    });

    this.watchRollout(app, kubeconfig, 'scale', RolloutSection.REPLICAS, false);

    return this.buildRuntimeResponse(app, kubeconfig);
  }

  async restartDeployment(appId: string): Promise<AppRuntimeResponseDto> {
    const { app, kubeconfig } = await this.resolveAppAndKubeconfig(appId);
    const refused = refusalOf(
      applicationAvailability({
        status: app.status,
        previousGoodRelease: false,
      }),
      'restart',
    );
    if (refused) throw new ConflictException(refused);
    const moving = databaseHaResizeRefusal(app.databaseHa);
    if (moving) throw new ConflictException(moving);
    await assertMayStart(this.clusterRepository.manager, app);
    const restartedAt = new Date().toISOString();
    if (databaseHaServes(app.databaseHa)) {
      await this.kubernetesService.mergePatchObject(kubeconfig, {
        apiVersion: CNPG_API_VERSION,
        kind: 'Cluster',
        metadata: {
          name: app.databaseHa.cluster,
          namespace: app.k8sNamespace,
          annotations: {
            [CNPG_RESTART_ANNOTATION]: restartedAt,
            ...commandMark(),
          },
        },
        spec: { primaryUpdateMethod: CNPG_PRIMARY_UPDATE_METHOD },
      });
      await this.appRevisionsRepository.createAuditEvent({
        applicationId: appId,
        eventType: AppEventType.RESTART,
        actor: { type: AppEventActorType.API },
        changeMetadata: { triggeredAt: restartedAt, highlyAvailable: true },
        envSnapshot: app.env ?? [],
      });
      return this.buildRuntimeResponse(app, kubeconfig);
    }
    await this.restartWithSavedEnv(app, kubeconfig);

    // Audit event
    await this.appRevisionsRepository.createAuditEvent({
      applicationId: appId,
      eventType: AppEventType.RESTART,
      actor: { type: AppEventActorType.API },
      changeMetadata: { triggeredAt: restartedAt },
      envSnapshot: app.env ?? [],
    });

    // Fire-and-forget: track the rollout until all pods have restarted
    this.watchRollout(app, kubeconfig, 'restart', RolloutSection.PODS, true);

    return this.buildRuntimeResponse(app, kubeconfig);
  }

  private async restartWithSavedEnv(
    app: ApplicationEntity,
    kubeconfig: string,
  ): Promise<void> {
    const wanted = renderedEnvOf(app);
    const held = new Set<string>();
    for (const { kind, name } of envSourcesOf(app.slug, wanted)) {
      const source = await this.kubernetesService.getResource(
        kubeconfig,
        kind,
        name,
        app.k8sNamespace,
      );
      for (const key of Object.keys(source?.data ?? {})) {
        held.add(keyHeld(kind, name, key));
      }
    }
    const restart = async () => {
      const { kind, name, resource } = await this.getWorkloadOrThrow(
        app,
        kubeconfig,
      );
      await this.kubernetesService.restartWorkload(
        kubeconfig,
        kind,
        app.k8sNamespace,
        name,
        {
          [ENV_HASH_ANNOTATION]: envHashOf(restartEnvOf(app)),
          ...commandMark(),
        },
        {
          containers: containersToRestart(app, wanted, resource, held),
          resourceVersion: resource?.metadata?.resourceVersion,
        },
      );
      this.logger.log(`Triggered rolling restart for ${kind} "${name}"`);
    };
    try {
      await restart();
    } catch (error) {
      // Something wrote to the workload between the read and the patch.
      if ((error as { code?: number }).code !== 409) throw error;
      await restart();
    }
  }

  /** Stop an application: scale to 0 replicas and mark it STOPPED. */
  async stop(appId: string): Promise<AppRuntimeResponseDto> {
    const current = await this.applicationsRepository.findById(appId);
    if (!current) {
      throw new NotFoundException(`Application ${appId} not found`);
    }
    const { app, kubeconfig } = await this.applyReplicas(appId, 0);
    await this.applicationsRepository.updateStatus(
      appId,
      ApplicationStatus.STOPPED,
    );
    await this.appRevisionsRepository.createAuditEvent({
      applicationId: appId,
      eventType: AppEventType.STOP,
      actor: { type: AppEventActorType.API },
      changeMetadata: { previousReplicas: current.replicas },
    });
    return this.buildRuntimeResponse(app, kubeconfig);
  }

  /** Start a stopped application: restore its replicas (>=1) and mark it RUNNING. */
  async start(appId: string, byCopy = false): Promise<AppRuntimeResponseDto> {
    const current = await this.applicationsRepository.findById(appId);
    if (!current) {
      throw new NotFoundException(`Application ${appId} not found`);
    }
    const replicas = startingCount(current);
    const { app, kubeconfig } = await this.applyReplicas(
      appId,
      replicas,
      byCopy,
    );
    await this.applicationsRepository.updateStatus(
      appId,
      ApplicationStatus.RUNNING,
    );
    await this.appRevisionsRepository.createAuditEvent({
      applicationId: appId,
      eventType: AppEventType.START,
      actor: { type: AppEventActorType.API },
      changeMetadata: { restoredReplicas: replicas },
    });
    return this.buildRuntimeResponse(app, kubeconfig);
  }

  /**
   * The volume that leaves use is the data the application ran on until now,
   * and says so; the one put in use stops saying it. Without this, going back
   * to the original volume listed the restored one as "never put in use",
   * and the original one — still paid for — was not listed at all.
   */
  private async markVolumesAfterSwap(
    kubeconfig: string,
    app: ApplicationEntity,
    leftUse: string,
    inUse: string,
  ): Promise<void> {
    const label = (name: string, labels: Record<string, string | null>) =>
      this.kubernetesService
        .mergePatchObject(kubeconfig, {
          apiVersion: 'v1',
          kind: 'PersistentVolumeClaim',
          metadata: { name, namespace: app.k8sNamespace, labels },
        })
        .catch((err: Error) =>
          this.logger.warn(
            `Could not relabel volume ${name} after the swap: ${err.message}`,
          ),
        );
    await label(leftUse, {
      [PREVIOUS_VOLUME_LABEL]: 'true',
      'flui-app-id': app.id,
    });
    await label(inUse, { [PREVIOUS_VOLUME_LABEL]: null });
  }

  async swapVolumeClaim(
    appId: string,
    volumeName: string,
    newClaimName: string,
    userId?: string,
  ): Promise<AppRuntimeResponseDto & { operationId: string }> {
    const { app, kubeconfig } = await this.resolveAppAndKubeconfig(appId);
    await assertMayStart(this.clusterRepository.manager, app);

    const { result, operationId } = await this.runner.run(
      {
        appId,
        operationType: OperationType.APP_VOLUME_SWAP,
        resourceName: app.slug,
        userId,
        metadata: { volumeName, newClaimName },
      },
      async () => {
        const {
          kind,
          name: deploymentName,
          resource: deployment,
        } = await this.getWorkloadOrThrow(app, kubeconfig);
        if (kind === 'StatefulSet' && this.statefulSetVolumeSwap) {
          return this.swapStatefulSetVolume(
            app,
            kubeconfig,
            deploymentName,
            volumeName,
            newClaimName,
          );
        }
        const volumes: any[] = deployment.spec?.template?.spec?.volumes ?? [];
        // By the application's name for the volume or by the volume it is
        // mounted from today: both are what a person reads in a listing.
        const target =
          volumes.find((v) => v.name === volumeName) ??
          volumes.find(
            (v) => v.persistentVolumeClaim?.claimName === volumeName,
          );
        if (!target?.persistentVolumeClaim) {
          const known = volumes
            .filter((v) => v.persistentVolumeClaim)
            .map((v) => v.name);
          throw new NotFoundException(
            `Volume "${volumeName}" with a PVC not found on ${kind} "${deploymentName}".` +
              (known.length ? ` Its volumes: ${known.join(', ')}.` : ''),
          );
        }
        const previousClaim = target.persistentVolumeClaim.claimName;
        volumeName = target.name;

        await this.kubernetesService.patchWorkloadVolumeClaimName(
          kubeconfig,
          kind,
          app.k8sNamespace,
          deploymentName,
          volumeName,
          newClaimName,
        );
        this.logger.log(
          `Swapped volume "${volumeName}" claimName ${previousClaim} → ${newClaimName} on ${kind} "${deploymentName}"`,
        );
        await this.markVolumesAfterSwap(
          kubeconfig,
          app,
          previousClaim,
          newClaimName,
        );

        const updatedVolumes = (app.volumes ?? []).map((v) =>
          v.name === volumeName ? { ...v, claimNameOverride: newClaimName } : v,
        );
        await this.applicationsRepository.update(appId, {
          volumes: updatedVolumes,
        });
        await this.appRevisionsRepository.createAuditEvent({
          applicationId: appId,
          eventType: AppEventType.RESTART,
          actor: { type: AppEventActorType.API },
          changeMetadata: {
            operation: 'pvc-swap',
            volumeName,
            previousClaim,
            newClaim: newClaimName,
          },
        });
        this.watchRollout(
          app,
          kubeconfig,
          'pvc-swap',
          RolloutSection.PODS,
          true,
        );
        return this.buildRuntimeResponse(app, kubeconfig);
      },
    );
    return { ...result, operationId };
  }

  /**
   * A database's claim cannot be repointed, so its volumes are exchanged
   * instead (see StatefulSetVolumeSwapService). The volume it was given is never
   * removed when that fails: it may be the only copy of what the database held.
   */
  private async swapStatefulSetVolume(
    app: ApplicationEntity,
    kubeconfig: string,
    statefulSet: string,
    volumeName: string,
    restoredClaim: string,
  ): Promise<AppRuntimeResponseDto> {
    const result = await this.statefulSetVolumeSwap!.swap({
      kubeconfig,
      namespace: app.k8sNamespace,
      statefulSet,
      volumeName,
      restoredClaim,
      appId: app.id,
    }).catch((err: Error) => {
      if (err instanceof HttpException) throw err;
      throw new BadRequestException(err.message);
    });
    await this.appRevisionsRepository.createAuditEvent({
      applicationId: app.id,
      eventType: AppEventType.RESTART,
      actor: { type: AppEventActorType.API },
      changeMetadata: {
        operation: 'volume-swap',
        volumeName,
        restoredFrom: restoredClaim,
        previousKeptAs: result.previousClaim,
      },
    });
    this.watchRollout(app, kubeconfig, 'pvc-swap', RolloutSection.PODS, true);
    return this.buildRuntimeResponse(app, kubeconfig);
  }

  // ── Rollout watcher ────────────────────────────────────────────────────────

  /**
   * Polls the Deployment replica status in the background and emits WebSocket
   * events until all pods are ready or the timeout is reached.
   * This method is intentionally fire-and-forget (not awaited by callers).
   */
  private watchRollout(
    app: ApplicationEntity,
    kubeconfig: string,
    operation: string,
    section: RolloutSection,
    indeterminate: boolean,
  ): void {
    const tell = this.rolloutTeller(app, operation);
    const run = async () => {
      const startTime = Date.now();
      const { kind: workloadKind, name: deploymentName } =
        await this.resolveWorkloadKind(app.id);

      // Short initial delay to let K8s register the update
      await this.sleep(1000);

      let deadline = startTime + ROLLOUT_TIMEOUT_MS;
      let waitingForRoom = false;
      while (Date.now() < deadline) {
        await this.sleep(
          waitingForRoom ? ROOM_WAIT_POLL_MS : ROLLOUT_POLL_INTERVAL_MS,
        );

        try {
          const detail = await this.kubernetesService.getResourceDetail(
            kubeconfig,
            workloadKind,
            deploymentName,
            app.k8sNamespace,
          );

          const desired = detail?.replicas?.desired ?? 0;
          const ready = detail?.replicas?.ready ?? 0;
          const available = detail?.replicas?.available ?? 0;
          const unavailable = detail?.replicas?.unavailable ?? 0;
          const scalingToZero = desired === 0;
          let percentage: number | null;
          if (indeterminate) {
            percentage = null;
          } else if (scalingToZero) {
            percentage = available + unavailable === 0 ? 100 : 0;
          } else {
            percentage = Math.round((ready / desired) * 100);
          }

          const room =
            !scalingToZero && ready < desired
              ? await this.roomWait(app, kubeconfig, desired, ready)
              : null;
          waitingForRoom = Boolean(room && ready + room.replicas >= desired);
          if (waitingForRoom) {
            deadline = Math.min(
              Date.now() + ROLLOUT_TIMEOUT_MS,
              startTime + ROOM_WAIT_MAX_MS,
            );
          }

          const pendingMessage = scalingToZero
            ? `Waiting for pods to terminate (${available + unavailable} remaining)`
            : `Waiting for pods to be ready (${ready}/${desired})`;
          this.gateway.emitRolloutProgress(app.id, {
            appId: app.id,
            operation,
            section,
            indeterminate,
            percentage,
            readyReplicas: ready,
            desiredReplicas: desired,
            message: waitingForRoom
              ? (room as RoomWaitDto).says
              : pendingMessage,
            waitingForRoom: waitingForRoom ? (room as RoomWaitDto).replicas : 0,
            timestamp: new Date(),
          });

          // A refusal, not a stall. The workload was accepted; its pods were
          // not, and the only place Kubernetes says so is here. Reporting it now
          // is the difference between "you have used all 12 pods of your trial"
          // and a spinner that gives up after the rollout timeout.
          const refusal = this.quotaRefusalOn(detail?.conditions);
          if (refusal) {
            this.gateway.emitRolloutFailed(app.id, {
              appId: app.id,
              operation,
              section,
              error: refusal,
              timestamp: new Date(),
            });
            tell(refusal);
            return;
          }

          const isComplete = scalingToZero
            ? available === 0 && unavailable === 0
            : ready >= desired;
          if (isComplete) {
            const runtimeSnapshot = await this.buildRuntimeResponse(
              app,
              kubeconfig,
            );
            this.gateway.emitRolloutCompleted(app.id, {
              appId: app.id,
              operation,
              section,
              duration: Date.now() - startTime,
              runtimeSnapshot,
              timestamp: new Date(),
            });
            tell(null);
            return;
          }
        } catch (err) {
          this.logger.warn(
            `[${app.id}] watchRollout poll error (will retry): ${err.message}`,
          );
        }
      }

      const error = waitingForRoom
        ? `Still waiting for a node after ${Math.round(ROOM_WAIT_MAX_MS / 3_600_000)} h: no node joined with room for the waiting replicas`
        : `Rollout timeout after ${ROLLOUT_TIMEOUT_MS / 1000}s`;
      this.gateway.emitRolloutFailed(app.id, {
        appId: app.id,
        operation,
        section,
        error,
        timestamp: new Date(),
      });
      tell(error);
    };

    run().catch((err) =>
      this.logger.error(`[${app.id}] watchRollout fatal error: ${err.message}`),
    );
  }

  /** Tells whoever asked for it how it ended, unless an approved request or an operation of its own does. */
  private rolloutTeller(
    app: ApplicationEntity,
    operation: string,
  ): (error: string | null) => void {
    if (currentCommandId() || operation === 'pvc-swap') return () => undefined;
    const startedAt = new Date();
    const by = currentUserId();
    return (error) => {
      const bell = this.moduleRef?.get(InboxBellService, { strict: false });
      for (const note of rolloutNotes(app, by, operation, startedAt, error)) {
        void bell?.send(note);
      }
    };
  }

  /**
   * The readable half of a refusal a workload is carrying, or null.
   *
   * `ReplicaFailure` is the condition a Deployment gets when its ReplicaSet
   * cannot create pods; the quota message travels inside it word for word. The
   * translation itself lives in one place for the whole product — this only
   * decides where to look.
   */
  private quotaRefusalOn(
    conditions: WorkloadCondition[] | undefined,
  ): string | null {
    for (const condition of conditions ?? []) {
      if (condition.status !== 'True' || !condition.message) continue;
      const refusal = describeQuotaRefusal(condition.message);
      if (refusal) return refusal.message;
    }
    return null;
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private async resolveAppAndKubeconfig(
    appId: string,
  ): Promise<{ app: ApplicationEntity; kubeconfig: string }> {
    const app = await this.applicationsRepository.findById(appId);
    if (!app) throw new NotFoundException(`Application ${appId} not found`);

    const cluster = await this.clusterRepository.findOne({
      where: { id: app.clusterId },
    });
    if (!cluster?.kubeconfigEncrypted) {
      throw new NotFoundException(
        `Cluster ${app.clusterId} has no kubeconfig available`,
      );
    }

    return {
      app,
      kubeconfig: this.encryptionService.decrypt(cluster.kubeconfigEncrypted),
    };
  }

  private async resolveWorkloadKind(
    appId: string,
  ): Promise<{ kind: string; name: string }> {
    const workloadKinds = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);
    const resources =
      await this.appResourcesRepository.findByApplicationId(appId);
    const primary = resources.find((r) => workloadKinds.has(r.kind));
    return {
      kind: primary?.kind ?? 'Deployment',
      name: primary?.name ?? appId,
    };
  }

  /** Resolve + fetch the app's primary workload (StatefulSet for persistent apps, else Deployment). */
  private async getWorkloadOrThrow(
    app: ApplicationEntity,
    kubeconfig: string,
  ): Promise<{ kind: string; name: string; resource: any }> {
    const { kind, name } = await this.resolveWorkloadKind(app.id);
    const resource = await this.kubernetesService.getResource(
      kubeconfig,
      kind,
      name,
      app.k8sNamespace,
    );
    if (!resource) {
      throw new NotFoundException(
        `${kind} "${name}" not found in namespace "${app.k8sNamespace}". Deploy the application first.`,
      );
    }
    return { kind, name, resource };
  }

  /**
   * A highly available database serves from its cluster's instances; the
   * single instance it keeps at zero copies would read as none running.
   */
  private async haReplicas<T extends object>(
    app: ApplicationEntity,
    kubeconfig: string,
    fallback: T,
  ): Promise<T | { desired: number; ready: number; available: number }> {
    const cluster = await this.kubernetesService
      .readObject(
        kubeconfig,
        CNPG_API_VERSION,
        'Cluster',
        app.databaseHa!.cluster,
        app.k8sNamespace,
      )
      .catch(() => null);
    if (!cluster) return fallback;
    const ready = Number(cluster.status?.readyInstances ?? 0);
    return {
      desired: Number(cluster.spec?.instances ?? app.databaseHa!.instances),
      ready,
      available: ready,
    };
  }

  private async buildRuntimeResponse(
    app: ApplicationEntity,
    kubeconfig: string,
  ): Promise<AppRuntimeResponseDto> {
    const { kind: workloadKind, name: workloadName } =
      await this.resolveWorkloadKind(app.id);
    const deploymentName = workloadName;

    const detail = await this.kubernetesService.getResourceDetail(
      kubeconfig,
      workloadKind,
      deploymentName,
      app.k8sNamespace,
    );

    const labelSelector = `app.kubernetes.io/instance=${app.id}`;
    const podMetrics = await this.kubernetesService.getPodMetrics(
      kubeconfig,
      app.k8sNamespace,
      labelSelector,
    );

    // Aggregate usage across all pods per container name
    const usageByContainer = new Map<
      string,
      { cpuTotal: number; memTotal: number; count: number }
    >();
    for (const pod of podMetrics) {
      for (const c of pod.containers) {
        const existing = usageByContainer.get(c.name) ?? {
          cpuTotal: 0,
          memTotal: 0,
          count: 0,
        };
        existing.cpuTotal += this.parseCpu(c.usage.cpu);
        existing.memTotal += this.parseMemory(c.usage.memory);
        existing.count += 1;
        usageByContainer.set(c.name, existing);
      }
    }

    const containers: ContainerRuntimeDetailDto[] = (
      detail?.containers ?? []
    ).map((c) => {
      const agg = usageByContainer.get(c.name);
      const usageDto: ContainerResourcesDto | undefined = agg
        ? {
            cpu: this.formatCpu(agg.cpuTotal),
            memory: this.formatMemory(agg.memTotal),
          }
        : undefined;

      return {
        name: c.name,
        image: c.image,
        requests: { cpu: c.requests.cpu, memory: c.requests.memory },
        limits: { cpu: c.limits.cpu, memory: c.limits.memory },
        usage: usageDto,
      };
    });

    const replicas = databaseHaServes(app.databaseHa)
      ? await this.haReplicas(app, kubeconfig, detail?.replicas ?? {})
      : (detail?.replicas ?? {});
    const pods = await this.kubernetesService
      .listPodsByLabel(kubeconfig, app.k8sNamespace, `flui-app-id=${app.id}`)
      .catch(() => [] as k8s.V1Pod[]);
    return {
      appId: app.id,
      deploymentName,
      namespace: app.k8sNamespace,
      replicas,
      containers,
      pods: await this.placementOf(app.clusterId, pods),
      restartPending: await this.restartPendingOf(
        app,
        kubeconfig,
        workloadKind,
        deploymentName,
      ),
      waitingForRoom: await this.roomWait(
        app,
        kubeconfig,
        replicas.desired ?? 0,
        replicas.ready ?? 0,
        pods,
      ),
      replicasRefusal: databaseHaReplicasRefusal(app.databaseHa),
      fixedCountRefusal: fixedCountRefusal(app),
      refused:
        (replicas.ready ?? 0) < (replicas.desired ?? 0)
          ? this.quotaRefusalOn(detail?.conditions)
          : null,
    };
  }

  /**
   * Saved variables the running pods do not have yet. Read against the
   * variables hash the pods were started with; a workload deployed before that
   * hash existed says nothing rather than guessing.
   */
  private async restartPendingOf(
    app: ApplicationEntity,
    kubeconfig: string,
    kind: string,
    name: string,
  ): Promise<{ changes: string[] } | null> {
    const live = await this.kubernetesService
      .getResource(kubeconfig, kind, name, app.k8sNamespace)
      .catch(() => null);
    const running =
      live?.spec?.template?.metadata?.annotations?.[ENV_HASH_ANNOTATION];
    if (!running || running === envHashOf(restartEnvOf(app))) return null;
    const last = (
      await this.appRevisionsRepository.findAllEvents(app.id, { limit: 20 })
    ).events.find(
      (event) =>
        [
          AppEventType.DEPLOY,
          AppEventType.ROLLBACK,
          AppEventType.RESTART,
        ].includes(event.eventType as AppEventType) &&
        Array.isArray(event.envSnapshot),
    );
    if (!last) return { changes: [] };
    const changes = envChanges(
      restartEnvOf({ ...app, env: last.envSnapshot }),
      restartEnvOf(app),
    );
    return changes.length ? { changes } : null;
  }

  private async placementOf(
    clusterId: string,
    pods: k8s.V1Pod[],
  ): Promise<PodPlacementDto[]> {
    const cluster = await this.clusterRepository.findOne({
      where: { id: clusterId },
      relations: ['nodes'],
    });
    const nodes = new Map((cluster?.nodes ?? []).map((n) => [n.serverName, n]));
    return pods
      .filter((pod) => isCurrentPod(pod))
      .map((pod) => {
        const on = pod.spec?.nodeName ?? null;
        const node = on ? nodes.get(on) : undefined;
        return {
          name: pod.metadata?.name ?? '',
          node: on,
          role: node ? roleOf(node.nodeType) : null,
          serverType: node?.serverType ?? null,
          region: node?.region ?? null,
          phase: pod.status?.phase ?? 'Unknown',
          ready:
            (pod.status?.containerStatuses ?? []).length > 0 &&
            (pod.status?.containerStatuses ?? []).every((c) => c.ready),
        };
      });
  }

  private async roomWait(
    app: ApplicationEntity,
    kubeconfig: string,
    desired: number,
    ready: number,
    listed?: k8s.V1Pod[],
  ): Promise<RoomWaitDto | null> {
    const pods =
      listed ??
      (await this.kubernetesService
        .listPodsByLabel(kubeconfig, app.k8sNamespace, `flui-app-id=${app.id}`)
        .catch(() => [] as k8s.V1Pod[]));
    const waiting = pods.filter(waitsForRoom);
    if (!waiting.length) return null;
    const head = `${desired} requested · ${ready} running · ${waiting.length} waiting for a new node`;
    const scaling = await this.scalingSays(app, waiting[0]);
    return {
      replicas: waiting.length,
      says: scaling ? `${head} — ${scaling.sentence}` : head,
      verdict: scaling?.verdict ?? null,
    };
  }

  private async scalingSays(
    app: ApplicationEntity,
    pod: k8s.V1Pod,
  ): Promise<{ sentence: string; verdict: string } | null> {
    if (!this.moduleRef) return null;
    try {
      const groups = this.moduleRef.get(ScalingGroupService, { strict: false });
      const onItsWay = (await groups.listForCluster(app.clusterId)).find(
        (group) => group.purchase?.state === 'buying',
      )?.purchase;
      if (onItsWay) {
        const where = onItsWay.region ? ` in ${onItsWay.region}` : '';
        return {
          sentence: `${onItsWay.shape ?? 'a node'}${where} is on its way (${onItsWay.operation.progress}%).`,
          verdict: 'buys',
        };
      }
      const engine = this.moduleRef.get(ScalingEngineService, {
        strict: false,
      });
      const ask = podRequest(pod, this.kubernetesService);
      const answer = await engine.whatIf(app.clusterId, {
        cpuMillicores: ask.cpuMillicores,
        memoryMi: ask.memoryMi,
        replicas: 1,
      });
      const sentence = answer.sentence.replace(
        /^It does not fit on the nodes already there[.,:]?\s*(and\s+)?/,
        '',
      );
      return {
        sentence,
        verdict: answer.verdict,
      };
    } catch (err) {
      this.logger.warn(
        `[${app.id}] scaling could not say what happens to its waiting replicas: ${(err as Error).message}`,
      );
      return null;
    }
  }

  private normalizedResources(dto: UpdateResourcesDto): UpdateResourcesDto {
    try {
      return normalizeResourcePair(dto);
    } catch (err) {
      if (err instanceof ResourceQuantityError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
  }

  private buildEntityResources(
    dto: UpdateResourcesDto,
    existing: ApplicationResources | undefined,
  ): ApplicationResources {
    const current: ApplicationResources = existing ?? {};
    return {
      cpu: {
        request: dto.requests?.cpu ?? current.cpu?.request,
        limit: dto.limits?.cpu ?? current.cpu?.limit,
      },
      memory: {
        request: dto.requests?.memory ?? current.memory?.request,
        limit: dto.limits?.memory ?? current.memory?.limit,
      },
    };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Minimal CPU/memory parsing for aggregating metrics (nanocores → millicores string)
  private parseCpu(raw: string): number {
    if (!raw) return 0;
    if (raw.endsWith('n')) return Number.parseInt(raw) / 1_000_000; // nanocores → millicores
    if (raw.endsWith('u')) return Number.parseInt(raw) / 1_000; // microcores → millicores
    if (raw.endsWith('m')) return Number.parseInt(raw); // millicores
    return Number.parseFloat(raw) * 1000; // cores → millicores
  }

  private formatCpu(millicores: number): string {
    if (millicores >= 1000) return `${(millicores / 1000).toFixed(2)}`;
    return `${Math.round(millicores)}m`;
  }

  private parseMemory(raw: string): number {
    if (!raw) return 0;
    if (raw.endsWith('Ki')) return Number.parseInt(raw) * 1024;
    if (raw.endsWith('Mi')) return Number.parseInt(raw) * 1024 * 1024;
    if (raw.endsWith('Gi')) return Number.parseInt(raw) * 1024 * 1024 * 1024;
    if (raw.endsWith('k')) return Number.parseInt(raw) * 1000;
    if (raw.endsWith('M')) return Number.parseInt(raw) * 1_000_000;
    if (raw.endsWith('G')) return Number.parseInt(raw) * 1_000_000_000;
    return Number.parseInt(raw);
  }

  private formatMemory(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024)
      return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}Gi`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(0)}Mi`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)}Ki`;
    return `${bytes}`;
  }
}

function roleOf(nodeType: string): 'master' | 'worker' {
  return nodeType === 'master' ? 'master' : 'worker';
}

function healedResources(resources: ResourcePair): ResourcePair | null {
  try {
    return normalizeResourcePair(resources);
  } catch {
    return null;
  }
}

/**
 * A pod that counts toward the replicas: neither going away nor finished. A
 * pod that ended (evicted, crashed out of an earlier rollout) keeps its node
 * in the list until it is cleaned up, and would read as a replica on it.
 */
export function isCurrentPod(pod: k8s.V1Pod): boolean {
  if (pod.metadata?.deletionTimestamp) return false;
  const phase = pod.status?.phase;
  return phase === 'Running' || phase === 'Pending';
}
