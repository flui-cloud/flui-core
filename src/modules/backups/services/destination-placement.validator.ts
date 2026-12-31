import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { BackupDestinationRepository } from '../repositories/backup-destination.repository';
import {
  SAME_PROVIDER_FLAG,
  placementOf,
  placedByStorageType,
} from '../utils/destination-placement.util';

/**
 * A backup on the cluster's own provider is allowed once the person accepts
 * that an outage of that provider takes both. Flui cannot place an opaque S3
 * endpoint at all, so refusing the providers it can recognise would only push
 * people towards the ones it cannot.
 */
@Injectable()
export class DestinationPlacementValidator {
  private readonly logger = new Logger(DestinationPlacementValidator.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusterRepo: Repository<ClusterEntity>,
    private readonly destRepo: BackupDestinationRepository,
  ) {}

  async assertOffProvider(
    clusterId: string,
    destinationId: string,
    sameProviderAccepted = false,
    /** Chosen for the whole cluster before this policy: an earlier release may have accepted it. */
    standing = false,
  ): Promise<void> {
    const [cluster, dest] = await Promise.all([
      this.clusterRepo.findOne({ where: { id: clusterId } }),
      this.destRepo.findById(destinationId),
    ]);
    if (!cluster || !dest) return;
    const placement = placementOf(
      cluster.provider,
      dest.provider,
      dest.endpoint,
    );
    if (placement === 'same-provider' && !sameProviderAccepted) {
      if (standing && !placedByStorageType(cluster.provider, dest.provider)) {
        this.logger.warn(
          `[placement] destination ${destinationId} of cluster ${clusterId} is at the provider of the cluster, going by its endpoint`,
        );
        return;
      }
      throw new BadRequestException(
        `Backup destination ${dest.name} is on the same provider (${cluster.provider}) as its cluster, so a provider-wide outage would take the workload and its backup together. ` +
          `Choose a destination on another provider, or keep this one by confirming it (${SAME_PROVIDER_FLAG}).`,
      );
    }
  }

  /**
   * The platform backup is the copy Flui is rebuilt from, so the same rule is
   * checked on every run, against the control cluster's provider of the day:
   * after a rebuild on another provider the answer can change.
   */
  async assertOffProviderStrict(
    controlProvider: string | null | undefined,
    destinationId: string,
    sameProviderAccepted = false,
  ): Promise<void> {
    const dest = await this.destRepo.findById(destinationId);
    if (!dest) {
      throw new BadRequestException(`Destination ${destinationId} not found`);
    }
    const placement = placementOf(
      controlProvider,
      dest.provider,
      dest.endpoint,
    );
    if (placement === 'unknown') {
      this.logger.warn(
        `[placement] platform destination ${destinationId} (${dest.provider}) cannot be placed against the control cluster (${controlProvider ?? 'unknown'})`,
      );
      return;
    }
    if (placement === 'same-provider' && !sameProviderAccepted) {
      if (!placedByStorageType(controlProvider, dest.provider)) {
        this.logger.warn(
          `[placement] platform destination ${destinationId} is at ${controlProvider}, the provider of the control cluster, going by its endpoint`,
        );
        return;
      }
      throw new BadRequestException(
        `Platform backup destination ${dest.name} is on the same provider (${controlProvider}) as the control cluster, so a provider-wide outage would take Flui and the copy it is rebuilt from together. ` +
          `Add a destination on another provider (flui provider connect <provider>, then flui backup quick-setup), or keep this one with: flui backup policy accept-same-provider <policy-id>`,
      );
    }
  }
}
