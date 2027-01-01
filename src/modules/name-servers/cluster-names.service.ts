import { Injectable, Logger } from '@nestjs/common';
import * as k8s from '@kubernetes/client-node';
import { NODE_PROBE_IMAGE } from '../../config/platform-images.config';
import { acmeArgsFor } from '../dns/utils/acme-resolvers.core';
import {
  NameServersChoice,
  certificateNameServers,
} from '../infrastructure/clusters/utils/name-servers.core';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { TRIED_NAME } from './tried-names.core';

const NAMESPACE = 'kube-system';
const CLUSTER_DNS = 'coredns';
const CERTIFICATES = 'cert-manager';
const ROLLOUT_MS = 180_000;
const LOOK_EVERY_MS = 2_000;

/** The part applications see: the cluster's own DNS, and the certificate checks. */
@Injectable()
export class ClusterNamesService {
  private readonly logger = new Logger(ClusterNamesService.name);

  constructor(private readonly kube: KubernetesService) {}

  /**
   * The cluster's DNS reads who to ask when its copies start, so they are
   * replaced, each new one answering before an old one goes. Applications ask
   * it, so none of them restarts.
   */
  async restart(kubeconfig: string): Promise<void> {
    await this.kube.mergePatchObject(kubeconfig, {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: CLUSTER_DNS, namespace: NAMESPACE },
      spec: {
        strategy: {
          type: 'RollingUpdate',
          rollingUpdate: { maxUnavailable: 0, maxSurge: 1 },
        },
        template: {
          metadata: {
            annotations: {
              'kubectl.kubernetes.io/restartedAt': new Date().toISOString(),
            },
          },
        },
      },
    });
    const until = Date.now() + ROLLOUT_MS;
    while (Date.now() < until) {
      const now = (await this.kube.getResource(
        kubeconfig,
        'Deployment',
        CLUSTER_DNS,
        NAMESPACE,
      )) as k8s.V1Deployment | null;
      if (now && rolledOut(now)) return;
      await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    }
    throw new Error("the cluster's own DNS did not start again in time");
  }

  /** Looks the names up as an application on this server does. */
  async found(
    kubeconfig: string,
    server: string,
    names: string[] = [TRIED_NAME],
  ): Promise<boolean> {
    try {
      const said = await this.kube.runImageOnNode(kubeconfig, server, {
        image: NODE_PROBE_IMAGE,
        command: [
          'sh',
          '-c',
          `all() { for one in ${names.join(' ')}; do timeout 5 nslookup -type=a "$one" >/dev/null 2>&1 || return 1; done; }; good=0; for i in 1 2 3 4 5 6 7; do if all; then good=$((good + 1)); else good=0; fi; [ "$good" -ge 3 ] && echo FOUND && exit 0; sleep 1; done; echo MISSING`,
        ],
      });
      return said.includes('FOUND');
    } catch (error) {
      this.logger.warn(
        `Names could not be tried on ${server}: ${(error as Error).message}`,
      );
      return false;
    }
  }

  /** False when this cluster issues no certificates, or is already set so. */
  async followWithCertificates(
    kubeconfig: string,
    choice: NameServersChoice,
  ): Promise<boolean> {
    const deployment = (await this.kube.getResource(
      kubeconfig,
      'Deployment',
      CERTIFICATES,
      CERTIFICATES,
    )) as k8s.V1Deployment | null;
    const container = deployment?.spec?.template?.spec?.containers?.[0];
    if (!container) return false;
    const args = acmeArgsFor(
      container.args ?? [],
      certificateNameServers(choice),
    );
    if (!args) return false;
    await this.kube.patchDeploymentContainerArgs(
      kubeconfig,
      CERTIFICATES,
      CERTIFICATES,
      container.name,
      args,
    );
    return true;
  }
}

export function rolledOut(deployment: k8s.V1Deployment): boolean {
  const wanted = deployment.spec?.replicas ?? 1;
  const now = deployment.status;
  return (
    (now?.observedGeneration ?? 0) >= (deployment.metadata?.generation ?? 0) &&
    (now?.updatedReplicas ?? 0) >= wanted &&
    (now?.availableReplicas ?? 0) >= wanted &&
    (now?.replicas ?? 0) === (now?.updatedReplicas ?? 0)
  );
}
