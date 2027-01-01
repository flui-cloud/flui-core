import type * as k8s from '@kubernetes/client-node';
import { NODE_PROBE_IMAGE } from '../../config/platform-images.config';

export const HOST_POD_NAMESPACE = 'kube-system';
export const HOST_POD_LIMIT_MS = 240_000;

/** Runs a script on a server as the server itself, from inside the cluster. */
export function hostPod(
  name: string,
  server: string,
  script: string,
): k8s.V1Pod {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name,
      namespace: HOST_POD_NAMESPACE,
      labels: {
        'managed-by': 'flui-cloud',
        // Finished ones left behind are cleared with the other probes.
        'flui.cloud/node-probe': 'true',
      },
    },
    spec: {
      nodeName: server,
      restartPolicy: 'Never',
      enableServiceLinks: false,
      hostPID: true,
      activeDeadlineSeconds: HOST_POD_LIMIT_MS / 1000,
      tolerations: [{ operator: 'Exists' }],
      containers: [
        {
          name: 'host',
          image: NODE_PROBE_IMAGE,
          imagePullPolicy: 'IfNotPresent',
          securityContext: { privileged: true },
          command: [
            'nsenter',
            '-t',
            '1',
            '-m',
            '-n',
            '--',
            '/bin/sh',
            '-c',
            script,
          ],
        },
      ],
    },
  };
}
