import type { V1Ingress, V1Job, V1Service } from '@kubernetes/client-node';
import { SPEED_NAMESPACE, SPEED_PORT } from './speed-programs.core';

/** Belongs to the program that sends, so it goes when the program goes. */
function ownedBy(sender: V1Job) {
  return {
    name: sender.metadata!.name!,
    namespace: SPEED_NAMESPACE,
    labels: sender.metadata!.labels,
    ownerReferences: [
      {
        apiVersion: 'batch/v1',
        kind: 'Job',
        name: sender.metadata!.name!,
        uid: sender.metadata!.uid!,
      },
    ],
  };
}

export function speedService(sender: V1Job): V1Service {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: ownedBy(sender),
    spec: {
      selector: { 'flui.cloud/speed-program': sender.metadata!.name! },
      ports: [{ port: SPEED_PORT }],
    },
  };
}

/** By name, never by path alone: that would answer on every domain of the cluster. */
export function speedIngress(
  sender: V1Job,
  host: string,
  token: string,
): V1Ingress {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: {
      ...ownedBy(sender),
      annotations: {
        'traefik.ingress.kubernetes.io/router.entrypoints': 'websecure',
        'traefik.ingress.kubernetes.io/router.tls': 'true',
      },
    },
    spec: {
      rules: [
        {
          host,
          http: {
            paths: [
              {
                path: `/${token}`,
                pathType: 'Exact',
                backend: {
                  service: {
                    name: sender.metadata!.name!,
                    port: { number: SPEED_PORT },
                  },
                },
              },
            ],
          },
        },
      ],
    },
  };
}
