import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import * as k8s from '@kubernetes/client-node';
import { NODE_PROBE_IMAGE } from '../../config/platform-images.config';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';

const NAMESPACE = 'kube-system';
const LIMIT_MS = 240_000;
const LOOK_EVERY_MS = 1_500;

/**
 * Runs a script on a server as the server itself: its files, its network, its
 * services. The image is one every server already holds, because when names are
 * not found there nothing can be downloaded, and that is when it is needed.
 */
@Injectable()
export class HostScriptService {
  constructor(private readonly kube: KubernetesService) {}

  async run(
    kubeconfig: string,
    server: string,
    script: string,
  ): Promise<string> {
    const { coreApi } = this.kube.getKubeClient(kubeconfig);
    const name = `flui-name-servers-${randomBytes(4).toString('hex')}`;
    await coreApi.createNamespacedPod({
      namespace: NAMESPACE,
      body: hostPod(name, server, script),
    });
    try {
      await this.ended(coreApi, name, server);
      return await this.kube.getPodLogs(kubeconfig, name, NAMESPACE);
    } finally {
      await coreApi
        .deleteNamespacedPod({ name, namespace: NAMESPACE })
        .catch(() => undefined);
    }
  }

  private async ended(
    coreApi: k8s.CoreV1Api,
    name: string,
    server: string,
  ): Promise<void> {
    const until = Date.now() + LIMIT_MS;
    while (Date.now() < until) {
      const pod = await coreApi
        .readNamespacedPod({ name, namespace: NAMESPACE })
        .catch(() => null);
      const phase = pod?.status?.phase;
      if (phase === 'Succeeded') return;
      if (phase === 'Failed') throw new Error(`${server} could not run it`);
      await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    }
    throw new Error(`${server} did not answer in time`);
  }
}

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
      namespace: NAMESPACE,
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
      activeDeadlineSeconds: LIMIT_MS / 1000,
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
