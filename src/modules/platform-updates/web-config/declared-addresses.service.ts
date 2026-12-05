import { Injectable } from '@nestjs/common';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { MasterAccessService } from '../services/master-access.service';
import {
  DashboardConfigService,
  WEB_CONFIG_FILE,
} from './dashboard-config.service';
import {
  PLATFORM_SECRETS_FILE,
  PlatformAddressService,
} from './platform-address.service';

const PLATFORM_SECRETS = 'flui-secrets';
const PLATFORM_NAMESPACE = 'flui-system';
const API_ADDRESS_KEYS = [
  'API_BASE_URL',
  'WEBHOOK_BASE_URL',
  'FRONTEND_URL',
  'OIDC_ISSUER',
] as const;

export interface AddressesPin {
  pinned: boolean;
  reason?: string;
}

/**
 * Writes the addresses a cluster serves now into the master files K3s
 * recreates its configuration from at every start. A domain moved by a Flui
 * that changed only the cluster lives nowhere else, and the next K3s restart
 * would hand the dashboard and the API the addresses of the installation.
 */
@Injectable()
export class DeclaredAddressesService {
  constructor(
    private readonly kubernetes: KubernetesService,
    private readonly masters: MasterAccessService,
    private readonly dashboardConfig: DashboardConfigService,
    private readonly platformAddresses: PlatformAddressService,
  ) {}

  /** Never throws: a reason says what still names the old addresses. */
  async pin(clusterId: string): Promise<AddressesPin> {
    let kubeconfig: string;
    let secrets: Record<string, string> | null;
    try {
      ({ kubeconfig } = await this.masters.masterAccess(clusterId));
      secrets = await this.kubernetes.readSecretData(
        kubeconfig,
        PLATFORM_SECRETS,
        PLATFORM_NAMESPACE,
      );
    } catch (error) {
      return {
        pinned: false,
        reason: `the cluster's configuration could not be read: ${(error as Error).message}`,
      };
    }

    const web = await this.dashboardConfig
      .declareLive(kubeconfig, clusterId)
      .catch((error: Error) => ({
        declared: 'failed' as const,
        reason: error.message,
      }));
    if (web?.declared === 'failed') {
      return {
        pinned: false,
        reason: `${WEB_CONFIG_FILE}: ${web.reason ?? 'unknown reason'}`,
      };
    }

    const values = Object.fromEntries(
      API_ADDRESS_KEYS.filter((key) => secrets?.[key]).map((key) => [
        key,
        secrets?.[key] as string,
      ]),
    );
    if (Object.keys(values).length === 0) return { pinned: true };
    const api = await this.platformAddresses.declare(clusterId, values);
    if (!api.declared) {
      return {
        pinned: false,
        reason: `${PLATFORM_SECRETS_FILE}: ${api.reason ?? 'unknown reason'}`,
      };
    }
    return { pinned: true };
  }
}
