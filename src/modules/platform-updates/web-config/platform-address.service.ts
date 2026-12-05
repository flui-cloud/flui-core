import { Injectable, Logger } from '@nestjs/common';
import { ManifestMasterService } from '../services/manifest-master.service';
import { MasterAccessService } from '../services/master-access.service';

export const PLATFORM_SECRETS_FILE = '00-secrets.yaml';

export interface PlatformAddressDeclaration {
  /** The master file now names these addresses, so a restart keeps them. */
  declared: boolean;
  reason?: string;
}

/**
 * The API's public addresses, written where the cluster recreates its
 * configuration from at every start. The values travel the way a rotated
 * credential does: the file carries a Secret, so it is never read back.
 */
@Injectable()
export class PlatformAddressService {
  private readonly logger = new Logger(PlatformAddressService.name);

  constructor(
    private readonly master: ManifestMasterService,
    private readonly masterAccess: MasterAccessService,
  ) {}

  /** Never throws: the change already holds on the cluster. */
  async declare(
    clusterId: string,
    values: Record<string, string>,
  ): Promise<PlatformAddressDeclaration> {
    try {
      const access = await this.masterAccess.masterAccess(clusterId);
      await this.master.replaceSecretValues(
        access.kubeconfig,
        access.node,
        PLATFORM_SECRETS_FILE,
        values,
      );
      return { declared: true };
    } catch (error) {
      const reason = (error as Error).message;
      this.logger.warn(
        `The API addresses changed on the cluster, but ${PLATFORM_SECRETS_FILE} on the master still holds the previous ones: ${reason}`,
      );
      return { declared: false, reason };
    }
  }
}
