import { Injectable, Logger } from '@nestjs/common';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { gateFailureCause } from '../utils/identity-console-gate.core';
import {
  DEVICE_PAGE_HASH_ANNOTATION,
  devicePageRoute,
} from '../utils/device-page-route.core';
import { IdentityConsoleService } from './identity-console.service';

interface RouteManifest {
  kind: string;
  metadata: {
    name: string;
    namespace: string;
    annotations: Record<string, string>;
  };
}

/** Keeps the page that adds a phone or computer reachable at the sign-in address. */
@Injectable()
export class DevicePageRouteService {
  private readonly logger = new Logger(DevicePageRouteService.name);
  private lastFailure: string | null = null;

  constructor(
    private readonly console: IdentityConsoleService,
    private readonly kubernetes: KubernetesService,
  ) {}

  /** Never throws: the next minute tries again. */
  async reconcile(): Promise<void> {
    try {
      const { kubeconfig, hosts } = await this.console.resolveTarget();
      if (hosts.length > 0) await this.put(kubeconfig, hosts);
      this.lastFailure = null;
    } catch (error) {
      const cause = gateFailureCause(error);
      if (cause !== this.lastFailure) {
        this.logger.warn(
          `The page that adds a device could not be put at the sign-in address: ${cause}`,
        );
      }
      this.lastFailure = cause;
    }
  }

  private async put(kubeconfig: string, hosts: string[]): Promise<void> {
    const route = devicePageRoute(hosts);
    const { kind, metadata } = route as unknown as RouteManifest;
    const found = await this.kubernetes.getResource(
      kubeconfig,
      kind,
      metadata.name,
      metadata.namespace,
    );
    const applied = (found?.body ?? found)?.metadata?.annotations?.[
      DEVICE_PAGE_HASH_ANNOTATION
    ];
    if (applied === metadata.annotations[DEVICE_PAGE_HASH_ANNOTATION]) return;
    await this.kubernetes.applyManifest(kubeconfig, JSON.stringify(route));
    this.logger.log(
      `The page that adds a device answers on ${hosts.join(', ')}`,
    );
  }
}
