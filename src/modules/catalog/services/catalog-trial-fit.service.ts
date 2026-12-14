import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
  SANDBOX_DOES_NOT_FIT_CODE,
  TrialRoom,
  trialFitRefusal,
} from '../../sandbox/constants/sandbox-install-fit';
import {
  SANDBOX_SPACE,
  SandboxSpaceReader,
} from '../../sandbox/services/sandbox-space.reader';
import { CatalogAppDefinitionEntity } from '../entities/catalog-app-definition.entity';
import { InstallCatalogAppDto } from '../dto/install-catalog-app.dto';
import { CatalogCapacityPreviewDto } from '../dto/catalog-capacity-preview.dto';
import { ResourceAvailabilityResponseDto } from '../../infrastructure/clusters/dto/resource-availability.dto';
import { trialInstallNeed } from '../utils/catalog-install-components';
import { parseCpuMillis } from '../../infrastructure/clusters/utils/rebuild-scope.util';
import { parseStorageQuantityToBytes } from '../../../common/utils/storage-quantity.util';

type FitInput = Pick<InstallCatalogAppDto, 'options' | 'resourceOverrides'>;

/** A quantity the dashboard parses as the cluster's own. */
const mebibytes = (bytes: number) => `${Math.round(bytes / (1024 * 1024))}Mi`;

/**
 * A guest's catalog install against their own trial space, before it starts:
 * the same answer for the install route and for the wizard's capacity step.
 */
@Injectable()
export class CatalogTrialFitService {
  private readonly logger = new Logger(CatalogTrialFitService.name);

  constructor(private readonly moduleRef: ModuleRef) {}

  async assertFits(
    userId: string,
    definition: CatalogAppDefinitionEntity,
    dto: FitInput,
  ): Promise<void> {
    const room = await this.roomFor(userId);
    if (!room) return;
    const refusal = trialFitRefusal(this.needOf(definition, dto), room);
    if (refusal) {
      throw new ForbiddenException({
        code: SANDBOX_DOES_NOT_FIT_CODE,
        message: refusal,
      });
    }
  }

  /** The wizard's capacity answer for a guest: their space, never the cluster's machines. */
  async preview(
    userId: string,
    definition: CatalogAppDefinitionEntity,
    dto: CatalogCapacityPreviewDto,
    cluster: ResourceAvailabilityResponseDto,
  ): Promise<ResourceAvailabilityResponseDto> {
    const room = await this.roomFor(userId);
    const refusal = room
      ? trialFitRefusal(this.needOf(definition, dto), room)
      : null;
    const cpu = (v: string | null) => parseCpuMillis(v ?? '0');
    const memory = (v: string | null) => parseStorageQuantityToBytes(v ?? '0');
    const total = room
      ? { cpu: room.cpuLimit.hard, memory: room.memoryLimit.hard }
      : cluster.total;
    const used = room
      ? {
          cpu: `${cpu(room.cpuLimit.used)}m`,
          memory: mebibytes(memory(room.memoryLimit.used)),
        }
      : cluster.used;
    const available = room
      ? {
          cpu: `${Math.max(0, cpu(room.cpuLimit.hard) - cpu(room.cpuLimit.used))}m`,
          memory: mebibytes(
            Math.max(
              0,
              memory(room.memoryLimit.hard) - memory(room.memoryLimit.used),
            ),
          ),
        }
      : cluster.available;
    return {
      ...cluster,
      canDeploy: refusal === null,
      reason: refusal === null ? null : 'insufficient_resources',
      reasonMessage: refusal,
      profile: null,
      total,
      used,
      available,
      autoscalingEnabled: false,
      placement: null,
    };
  }

  private needOf(definition: CatalogAppDefinitionEntity, dto: FitInput) {
    return trialInstallNeed(
      definition.name,
      definition.manifest,
      dto.options ?? {},
      dto.resourceOverrides,
    );
  }

  private async roomFor(userId: string): Promise<TrialRoom | null> {
    try {
      const reader = this.moduleRef.get<SandboxSpaceReader>(SANDBOX_SPACE, {
        strict: false,
      });
      return await reader.roomFor(userId);
    } catch (error) {
      this.logger.warn(
        `Trial space of ${userId} not read: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }
}
