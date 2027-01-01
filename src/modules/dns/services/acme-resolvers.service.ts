import { Injectable, Logger } from '@nestjs/common';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import {
  NameServersChoice,
  certificateNameServers,
} from '../../infrastructure/clusters/utils/name-servers.core';
import {
  ACME_PUBLIC_NAMESERVERS,
  acmeArgsFor,
  acmeResolverState,
  publicNameservers,
} from '../utils/acme-resolvers.core';

const NAMESPACE = 'cert-manager';
const DEPLOYMENT = 'cert-manager';

export interface AcmeResolverReading {
  pinned: boolean;
  nameservers: string | null;
}

@Injectable()
export class AcmeResolversService {
  private readonly logger = new Logger(AcmeResolversService.name);
  private readonly settled = new Set<string>();

  constructor(private readonly kubernetesService: KubernetesService) {}

  /** Null when cert-manager cannot be read on the cluster. */
  async read(kubeconfig: string): Promise<AcmeResolverReading | null> {
    const container = await this.controller(kubeconfig);
    if (!container) return null;
    const { pinned, nameservers } = acmeResolverState(container.args);
    return { pinned, nameservers };
  }

  /**
   * Pins the resolvers once per cluster and process; a cluster already pinned
   * costs one read. Never throws: a certificate check through the cluster's
   * resolver is slower, not broken, and must not stop an endpoint.
   *
   * On its own it follows the name servers chosen for the cluster, and adds
   * nothing where the provider's own were chosen. `force` is a person asking
   * for public ones, whatever the cluster uses.
   */
  async ensure(
    clusterId: string,
    kubeconfig: string,
    options: { force?: boolean; choice?: NameServersChoice | null } = {},
  ): Promise<boolean> {
    if (this.settled.has(clusterId) && !options.force) return false;
    try {
      const container = await this.controller(kubeconfig);
      if (!container) return false;
      const nextArgs = options.force
        ? publicArgs(container.args)
        : missingArgs(container.args, options.choice);
      if (nextArgs) {
        await this.kubernetesService.patchDeploymentContainerArgs(
          kubeconfig,
          NAMESPACE,
          DEPLOYMENT,
          container.name,
          nextArgs,
        );
        this.logger.log(
          `[acme-resolvers] cluster=${clusterId} set how names are checked for certificates`,
        );
      }
      this.settled.add(clusterId);
      return !!nextArgs;
    } catch (err) {
      this.logger.warn(
        `[acme-resolvers] cluster=${clusterId} could not be pinned: ${(err as Error).message}`,
      );
      return false;
    }
  }

  private async controller(
    kubeconfig: string,
  ): Promise<{ name: string; args: string[] } | null> {
    const resource = await this.kubernetesService.getResource(
      kubeconfig,
      'Deployment',
      DEPLOYMENT,
      NAMESPACE,
    );
    const body = resource?.body ?? resource;
    const container = body?.spec?.template?.spec?.containers?.[0];
    if (!container?.name) return null;
    return { name: container.name, args: container.args ?? [] };
  }
}

function missingArgs(
  args: string[],
  choice?: NameServersChoice | null,
): string[] | null {
  const wanted = choice
    ? certificateNameServers(choice)
    : ACME_PUBLIC_NAMESERVERS;
  return wanted ? acmeResolverState(args, wanted).nextArgs : null;
}

function publicArgs(args: string[]): string[] | null {
  const now = acmeResolverState(args);
  return now.pinned && publicNameservers(now.nameservers)
    ? null
    : acmeArgsFor(args, ACME_PUBLIC_NAMESERVERS);
}
