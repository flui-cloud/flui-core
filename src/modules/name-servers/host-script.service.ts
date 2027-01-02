import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import * as k8s from '@kubernetes/client-node';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import {
  HOST_POD_LIMIT_MS,
  HOST_POD_NAMESPACE,
  hostPod,
} from './host-pod.core';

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
    purpose = 'name-servers',
  ): Promise<string> {
    const { coreApi } = this.kube.getKubeClient(kubeconfig);
    const name = `flui-${purpose}-${randomBytes(4).toString('hex')}`;
    await coreApi.createNamespacedPod({
      namespace: HOST_POD_NAMESPACE,
      body: hostPod(name, server, script),
    });
    try {
      await this.ended(coreApi, name, server);
      return await this.kube.getPodLogs(kubeconfig, name, HOST_POD_NAMESPACE);
    } finally {
      await coreApi
        .deleteNamespacedPod({ name, namespace: HOST_POD_NAMESPACE })
        .catch(() => undefined);
    }
  }

  private async ended(
    coreApi: k8s.CoreV1Api,
    name: string,
    server: string,
  ): Promise<void> {
    const until = Date.now() + HOST_POD_LIMIT_MS;
    while (Date.now() < until) {
      const pod = await coreApi
        .readNamespacedPod({ name, namespace: HOST_POD_NAMESPACE })
        .catch(() => null);
      const phase = pod?.status?.phase;
      if (phase === 'Succeeded') return;
      if (phase === 'Failed') throw new Error(`${server} could not run it`);
      await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    }
    throw new Error(`${server} did not answer in time`);
  }
}
