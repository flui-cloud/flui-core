import { Injectable } from '@nestjs/common';
import * as k8s from '@kubernetes/client-node';
import { randomBytes } from 'node:crypto';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { BootstrapFilesService } from './bootstrap-files.service';
import { ManifestMasterService } from './manifest-master.service';
import { MasterAccessService } from './master-access.service';
import {
  CERTIFICATE_MODULE,
  CertificateStackPlan,
  CERTIFICATE_NAMESPACE,
  CERTIFICATE_STACK,
  RunningPart,
  STACK_JOB_DEADLINE_SECONDS,
  StackChange,
  VERIFIED_DOWNLOAD_MODULE,
  describeChange,
  logTail,
  stackChanges,
  stackExitCode,
  stackJobManifest,
  stackPayload,
  stackPayloadManifest,
  stackTargets,
  unavailableParts,
} from '../utils/certificate-stack.util';

const POLL_MS = 10_000;
const JOB_WAIT_MS = (STACK_JOB_DEADLINE_SECONDS + 120) * 1000;

/**
 * Brings cert-manager and its DNS-01 webhooks on an existing cluster to the
 * versions the release's bootstrap installs on a new one, by running that
 * bootstrap's own module on the cluster's master.
 */
@Injectable()
export class CertificateStackService {
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  now: () => number = () => Date.now();

  constructor(
    private readonly kubernetes: KubernetesService,
    private readonly masters: MasterAccessService,
    private readonly bootstrap: BootstrapFilesService,
    private readonly manifestMaster: ManifestMasterService,
  ) {}

  async plan(clusterId: string, ref: string): Promise<CertificateStackPlan> {
    const module = await this.bootstrap.text(ref, CERTIFICATE_MODULE);
    if (!module) return { supported: false, changes: [] };
    const { kubeconfig } = await this.masters.masterAccess(clusterId);
    return {
      supported: true,
      changes: stackChanges(
        await this.running(kubeconfig),
        stackTargets(module),
      ),
    };
  }

  /**
   * Runs the release's module on the cluster's master when anything is behind,
   * checks what it left and returns what moved; null when the release's
   * bootstrap has no module to run.
   */
  async run(clusterId: string, ref: string): Promise<StackChange[] | null> {
    const [module, helpers] = await Promise.all([
      this.bootstrap.text(ref, CERTIFICATE_MODULE),
      this.bootstrap.text(ref, VERIFIED_DOWNLOAD_MODULE),
    ]);
    if (!module) return null;
    if (!helpers) {
      throw new Error(
        `The bootstrap at ${ref} has no ${VERIFIED_DOWNLOAD_MODULE}.`,
      );
    }
    const access = await this.masters.masterAccess(clusterId);
    const targets = stackTargets(module);
    const before = stackChanges(await this.running(access.kubeconfig), targets);
    if (before.length === 0) return [];

    const logs = await this.runJob(
      access.kubeconfig,
      access.node,
      stackPayload(helpers, module),
    );
    const code = stackExitCode(logs);
    if (code !== 0) {
      const how =
        code === null ? 'did not finish' : `stopped with status ${code}`;
      throw new Error(`The cert-manager module ${how}: ${logTail(logs)}`);
    }

    const after = await this.running(access.kubeconfig);
    const left = stackChanges(after, targets);
    if (left.length > 0) {
      throw new Error(
        `The module finished, but these did not move: ${left.map(describeChange).join(', ')}.`,
      );
    }
    const down = unavailableParts(after, targets);
    if (down.length > 0) {
      throw new Error(`Not available after the update: ${down.join(', ')}.`);
    }
    return before;
  }

  private async running(
    kubeconfig: string,
  ): Promise<Map<string, RunningPart | null>> {
    const out = new Map<string, RunningPart | null>();
    for (const part of CERTIFICATE_STACK) {
      const deployment = await this.kubernetes.getResource(
        kubeconfig,
        'Deployment',
        part.deployment,
        CERTIFICATE_NAMESPACE,
      );
      if (!deployment) {
        out.set(part.deployment, null);
        continue;
      }
      const status = deployment.status ?? {};
      const replicas = deployment.spec?.replicas ?? 1;
      out.set(part.deployment, {
        image: deployment.spec?.template?.spec?.containers?.[0]?.image ?? null,
        available:
          (status.availableReplicas ?? 0) >= 1 &&
          (status.updatedReplicas ?? 0) >= replicas,
      });
    }
    return out;
  }

  private async runJob(
    kubeconfig: string,
    node: string,
    payload: Record<string, string>,
  ): Promise<string> {
    const name = `flui-certificates-${randomBytes(4).toString('hex')}`;
    const namespace = await this.manifestMaster.jobNamespace(kubeconfig);
    try {
      await this.kubernetes.applyManifest(
        kubeconfig,
        stackPayloadManifest(name, namespace, payload),
      );
      await this.kubernetes.applyManifest(
        kubeconfig,
        stackJobManifest(name, namespace, node),
      );
      await this.awaitJob(kubeconfig, name, namespace);
      return await this.jobLogs(kubeconfig, name, namespace);
    } finally {
      await this.kubernetes
        .deleteResource(kubeconfig, 'Job', name, namespace)
        .catch(() => undefined);
      await this.kubernetes
        .deleteResource(kubeconfig, 'ConfigMap', name, namespace)
        .catch(() => undefined);
    }
  }

  private async awaitJob(
    kubeconfig: string,
    name: string,
    namespace: string,
  ): Promise<void> {
    const until = this.now() + JOB_WAIT_MS;
    while (this.now() < until) {
      const job = await this.kubernetes.getResource(
        kubeconfig,
        'Job',
        name,
        namespace,
      );
      if ((job?.status?.succeeded ?? 0) > 0) return;
      if ((job?.status?.failed ?? 0) > 0) {
        const logs = await this.jobLogs(kubeconfig, name, namespace).catch(
          () => '',
        );
        throw new Error(
          `The job on the master failed: ${logTail(logs) || 'no output'}`,
        );
      }
      await this.sleep(POLL_MS);
    }
    throw new Error('The job on the master did not finish in time.');
  }

  private async jobLogs(
    kubeconfig: string,
    name: string,
    namespace: string,
  ): Promise<string> {
    const kc = this.kubernetes.makeKubeConfig(kubeconfig);
    const coreApi = kc.makeApiClient(k8s.CoreV1Api);
    const pods = await coreApi.listNamespacedPod({
      namespace,
      labelSelector: `flui-certificate-stack-job=${name}`,
    });
    const podName = pods.items?.[0]?.metadata?.name;
    if (!podName) throw new Error(`No pod was found for the job ${name}.`);
    return this.kubernetes.getPodLogs(kubeconfig, podName, namespace);
  }
}
