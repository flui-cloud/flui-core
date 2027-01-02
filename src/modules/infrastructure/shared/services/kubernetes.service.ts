import { overrideKubeconfigServer } from '../../../../common/k8s/kubeconfig-server-override';
import { randomBytes } from 'node:crypto';
import { TOPOLOGY_ZONE_LABEL } from '../../../providers/core/node-topology';
import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import * as k8s from '@kubernetes/client-node';
import { Writable, Readable } from 'node:stream';
import { describeQuotaRefusal } from '../../../shared/utils/quota-refusal.util';
import { NOT_PAUSED } from '../utils/volume-pause-marks';
import { withRequestTimeout } from '../utils/kube-request-timeout.util';
import {
  releaseKubeConfig,
  TtlLruCache,
  kubeconfigCacheKey,
  newPooledKubeConfig,
} from './kube-client-cache';
import { apiVersionForKind } from '../utils/kube-api-version.util';
import {
  WaitingForRoomError,
  roomWaitSeconds,
} from '../utils/waits-for-room.util';
import {
  ImageDownloadWait,
  imagesStillDownloading,
} from '../utils/image-download.util';
import { fenceWaitProblem } from '../utils/fence-wait-problem.util';
import { runningPodForDatabase } from '../utils/database-pod.util';
import {
  previousApplied,
  prunesDroppedFields,
  withDroppedFieldsRemoved,
} from '../utils/merge-patch-removals.util';
import { NODE_PROBE_IMAGE } from '../../../../config/platform-images.config';

export interface ContainerResources {
  cpu: string | null;
  memory: string | null;
}

export interface ContainerDetail {
  name: string;
  image: string;
  requests: ContainerResources;
  limits: ContainerResources;
}

export interface ReplicaInfo {
  desired?: number;
  ready?: number;
  available?: number;
  unavailable?: number;
  updated?: number;
}

export interface WorkloadCondition {
  type: string;
  status: string;
  reason?: string;
  message?: string;
}

export interface ResourceDetail {
  replicas: ReplicaInfo;
  containers: ContainerDetail[];
  /**
   * Read verbatim off the workload.
   *
   * A Deployment whose pods are refused by a ResourceQuota is itself accepted —
   * `spec.replicas` is not admission-checked — and the refusal only ever appears
   * here, as `ReplicaFailure`. Without it a guest over their pod ceiling watches
   * a spinner until the rollout times out, which reads as a broken product
   * rather than as a limit they have reached.
   */
  conditions: WorkloadCondition[];
}

export interface ContainerMetrics {
  name: string;
  usage: { cpu: string; memory: string };
}

export interface PodMetrics {
  name: string;
  containers: ContainerMetrics[];
}

/**
 * The label Flui stamps on every namespace it creates, and the selector that
 * asks for exactly those. Declared once so that "namespaces Flui made" is the
 * same statement where it is written and where it is read.
 */
export const FLUI_NAMESPACE_LABEL = 'managed-by';
export const FLUI_NAMESPACE_LABEL_VALUE = 'flui-cloud';
export const FLUI_NAMESPACE_LABEL_SELECTOR = `${FLUI_NAMESPACE_LABEL}=${FLUI_NAMESPACE_LABEL_VALUE}`;

/** The only two pod phases from which no further write can come. */
const TERMINAL_POD_PHASES = new Set(['Succeeded', 'Failed']);

/**
 * The workload will not become ready, and the cluster has said why.
 *
 * Named so the polling loop can tell it apart from the transient read errors it
 * is meant to ride out: retrying a refusal only spends the timeout before
 * saying the same thing, with the cause lost.
 */
export class AdmissionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    // Without this the name stays `Error`, and a log line loses the one word
    // that says this was a refusal rather than a fault.
    this.name = 'AdmissionRefusedError';
  }
}

/** The client's own words for a kind the cluster has no definition for. */
export function isKindNotServed(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith('Unrecognized API version and kind')
  );
}

/** How often a stalled rollout is asked what Kubernetes said about it. */
const EVENT_CHECK_INTERVAL_MS = 30_000;

/** `eventTime` on the newer API, `lastTimestamp` on the older one. */
const timeOfEvent = (event: k8s.CoreV1Event): number =>
  new Date(event.lastTimestamp ?? event.eventTime ?? 0).getTime();

/** Long enough for the scheduler to have tried every node, short enough not to look like a hang. */
const ROOM_SETTLE_SECONDS = 45;

/** How long a wait extended for an image download lasts before the pods are asked again. */
const STDERR_KEPT = 8_192;
const DOWNLOAD_RECHECK_MS = 60_000;

/** How often a rollout is asked whether it is ready. */
const READY_POLL_MS = 5000;

/** The extra time a wait allows for an image download, granted only where the pods can be found. */
const downloadGraceMs = (selector?: string, download?: ImageDownloadWait) =>
  selector && download ? download.graceMs : 0;

/** The busybox K3s already keeps on every node. */
export { NODE_PROBE_IMAGE };

const DNS_RESPREAD_ANNOTATION = 'flui.cloud/dns-respread-at';

@Injectable()
export class KubernetesService {
  private readonly logger = new Logger(KubernetesService.name);
  private readonly kubeConfigs = new TtlLruCache<k8s.KubeConfig>(
    undefined,
    undefined,
    undefined,
    releaseKubeConfig,
  );
  private readonly objectApis = new TtlLruCache<k8s.KubernetesObjectApi>();
  private readonly typedClients = new TtlLruCache<{
    coreApi: k8s.CoreV1Api;
    appsApi: k8s.AppsV1Api;
    batchApi: k8s.BatchV1Api;
    networkingApi: k8s.NetworkingV1Api;
  }>();

  /**
   * Public wrapper to expose a patched KubeConfig instance.
   * Use this when you need to instantiate k8s client classes directly
   * (e.g. k8s.Log for log streaming) rather than through getKubeClient().
   */
  /** Every IPv4 address the cluster's nodes report, internal and external. */
  async listNodeAddresses(kubeconfigContent: string): Promise<string[]> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const nodes = await coreApi.listNode();
    return (nodes.items ?? []).flatMap((node) =>
      (node.status?.addresses ?? [])
        .filter((a) => a.type === 'ExternalIP' || a.type === 'InternalIP')
        .map((a) => a.address),
    );
  }

  /**
   * The distinct CPU architectures of the nodes a pod can be scheduled on.
   * Cordoned nodes are left out; tainted ones stay, since a workload may
   * tolerate the taint. With every node cordoned, all nodes count.
   */
  async listSchedulableNodeArchitectures(
    kubeconfigContent: string,
  ): Promise<string[]> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const nodes = (await coreApi.listNode()).items ?? [];
    const schedulable = nodes.filter((node) => !node.spec?.unschedulable);
    const reserved = (node: k8s.V1Node) =>
      (node.spec?.taints ?? []).some(
        (t) =>
          t.effect === 'NoSchedule' &&
          /node-role\.kubernetes\.io\/(control-plane|master)/.test(t.key),
      );
    const workers = schedulable.filter((node) => !reserved(node));
    const pool = workers.length
      ? workers
      : schedulable.length
        ? schedulable
        : nodes;
    const architectures = pool
      .map((node) => node.status?.nodeInfo?.architecture)
      .filter((arch): arch is string => !!arch);
    return [...new Set(architectures)];
  }

  makeKubeConfig(kubeconfigContent: string): k8s.KubeConfig {
    const kc = new k8s.KubeConfig();
    kc.loadFromString(this.patchKubeconfigServer(kubeconfigContent));
    return withRequestTimeout(kc);
  }

  /**
   * Patch the kubeconfig server URL using KUBECONFIG_SERVER_OVERRIDE env var,
   * then load it into a KubeConfig instance.
   * All public methods that accept a kubeconfig string go through this helper
   * so the patch is applied exactly once regardless of which service calls us.
   */
  private loadKubeconfig(kubeconfigContent: string): k8s.KubeConfig {
    const patched = this.patchKubeconfigServer(kubeconfigContent);
    return this.kubeConfigs.getOrCreate(kubeconfigCacheKey(patched), () => {
      const kc = newPooledKubeConfig();
      kc.loadFromString(patched);
      return withRequestTimeout(kc);
    });
  }

  private objectApi(kubeconfigContent: string): k8s.KubernetesObjectApi {
    return this.objectApis.getOrCreate(
      kubeconfigCacheKey(this.patchKubeconfigServer(kubeconfigContent)),
      () =>
        k8s.KubernetesObjectApi.makeApiClient(
          this.loadKubeconfig(kubeconfigContent),
        ),
    );
  }

  /**
   * Get Kubernetes client from kubeconfig string
   */
  getKubeClient(kubeconfigContent: string): {
    coreApi: k8s.CoreV1Api;
    appsApi: k8s.AppsV1Api;
    batchApi: k8s.BatchV1Api;
    networkingApi: k8s.NetworkingV1Api;
  } {
    const clients = this.typedClients.getOrCreate(
      kubeconfigCacheKey(this.patchKubeconfigServer(kubeconfigContent)),
      () => {
        const kc = this.loadKubeconfig(kubeconfigContent);
        return {
          coreApi: kc.makeApiClient(k8s.CoreV1Api),
          appsApi: kc.makeApiClient(k8s.AppsV1Api),
          batchApi: kc.makeApiClient(k8s.BatchV1Api),
          networkingApi: kc.makeApiClient(k8s.NetworkingV1Api),
        };
      },
    );
    return { ...clients };
  }

  /**
   * Canonicalize a parsed spec into the exact JSON string that will be stored
   * on K8s under `metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"]`.
   *
   * MUTATES `spec`: ensures `metadata.annotations` exists (possibly as {}) and
   * strips any pre-existing last-applied-configuration key before serializing.
   * The returned string is the canonical form that drift detection will hash —
   * both sides (apply-time and reconcile-time) must produce identical bytes.
   *
   * Keep this the single source of truth — do not inline this logic elsewhere.
   */
  buildLastAppliedConfiguration(spec: any): string {
    spec.metadata = spec.metadata || {};
    spec.metadata.annotations = spec.metadata.annotations || {};
    delete spec.metadata.annotations[
      'kubectl.kubernetes.io/last-applied-configuration'
    ];
    return JSON.stringify(spec);
  }

  /**
   * Applies every document server-side, as `kubectl apply --server-side`
   * does. For manifests whose objects are too large to carry a
   * last-applied-configuration annotation, such as operator CRDs.
   */
  async serverSideApply(
    kubeconfigContent: string,
    manifestYaml: string,
  ): Promise<number> {
    const client = this.objectApi(kubeconfigContent);
    let applied = 0;
    for (const spec of k8s.loadAllYaml(manifestYaml)) {
      if (!spec || Object.keys(spec).length === 0) continue;
      await client.patch(
        spec,
        undefined,
        undefined,
        'flui-api',
        true,
        k8s.PatchStrategy.ServerSideApply,
      );
      applied++;
    }
    return applied;
  }

  /**
   * Apply manifest from YAML string
   * Supports multiple documents separated by ---
   */
  async applyManifest(
    kubeconfigContent: string,
    manifestYaml: string,
    options: { pruneDroppedFields?: boolean } = {},
  ): Promise<any[]> {
    const client = this.objectApi(kubeconfigContent);
    const specs = k8s.loadAllYaml(manifestYaml);
    const results = [];

    for (const spec of specs) {
      // Skip empty documents
      if (!spec || Object.keys(spec).length === 0) {
        continue;
      }

      // Stamp the canonical last-applied-configuration annotation. The string
      // written here must byte-match what the deploy processor hashes as
      // desiredHash — centralized via buildLastAppliedConfiguration().
      const lastApplied = this.buildLastAppliedConfiguration(spec);
      spec.metadata.annotations[
        'kubectl.kubernetes.io/last-applied-configuration'
      ] = lastApplied;

      try {
        // Try to create the resource
        const createResponse = await client.create(spec);
        this.logger.log(
          `Created ${spec.kind}/${spec.metadata?.name} in namespace ${spec.metadata?.namespace || 'default'}`,
        );
        results.push(createResponse.body);
      } catch (error) {
        // If resource already exists, patch it
        // Use MergePatch because CRDs (e.g. cert-manager ClusterIssuer) do not
        // support the default StrategicMergePatch content type.
        if (await this.alreadyExists(client, spec, error)) {
          const body =
            options.pruneDroppedFields && prunesDroppedFields(spec.kind)
              ? withDroppedFieldsRemoved(
                  await this.previousAppliedOf(client, spec),
                  spec as Record<string, unknown>,
                )
              : spec;
          const patchResponse = await client
            .patch(
              body as typeof spec,
              undefined,
              undefined,
              undefined,
              undefined,
              k8s.PatchStrategy.MergePatch,
            )
            .catch((refused) => {
              throw this.asQuotaRefusalIfItIsOne(refused);
            });
          this.logger.log(
            `Patched ${spec.kind}/${spec.metadata?.name} in namespace ${spec.metadata?.namespace || 'default'}`,
          );
          results.push(patchResponse.body);
        } else {
          this.logger.error(
            `Failed to apply ${spec.kind}/${spec.metadata?.name}: ${error.message}`,
          );
          throw this.asQuotaRefusalIfItIsOne(error);
        }
      }
    }

    return results;
  }

  private async previousAppliedOf(
    client: k8s.KubernetesObjectApi,
    spec: k8s.KubernetesObject,
  ): Promise<Record<string, unknown> | null> {
    try {
      const live = await client.read(spec as any);
      return previousApplied((live as any)?.body ?? live);
    } catch {
      return null;
    }
  }

  /**
   * A Service that pins its clusterIP is refused with 422 ("already
   * allocated") rather than 409 when it exists: the address is checked before
   * the name. So is a quota, with 403: what exists already is counted twice.
   */
  private async alreadyExists(
    client: k8s.KubernetesObjectApi,
    spec: { kind?: string; spec?: { clusterIP?: string } },
    error: unknown,
  ): Promise<boolean> {
    const code = this.httpCode(error);
    if (code === 409) return true;
    const isPinned =
      code === 422 && spec.kind === 'Service' && !!spec.spec?.clusterIP;
    if (!isPinned && !describeQuotaRefusal(error)) return false;
    try {
      const live: any = await client.read(spec as any);
      return isPinned || !(live?.body ?? live)?.metadata?.deletionTimestamp;
    } catch {
      return false;
    }
  }

  /**
   * The one place an admission refusal becomes a sentence.
   *
   * Every manifest this product applies goes through `applyManifest`, so a quota
   * or LimitRange refusal is recognised here once instead of at each of the
   * callers that would otherwise each have to know what a Kubernetes 403 looks
   * like. The translated error keeps the refusal's own numbers and carries a
   * code, so the deploy processor writes a readable sentence into the
   * application's `errorMessage` and the HTTP filter hands the code to the
   * interface — neither of them changed to get it.
   *
   * Anything that is not a quota refusal is rethrown untouched: a fault must
   * stay a fault.
   */
  private asQuotaRefusalIfItIsOne(error: unknown): unknown {
    const refusal = describeQuotaRefusal(error);
    if (!refusal) return error;
    return new ForbiddenException({
      message: refusal.message,
      code: refusal.code,
    });
  }

  /**
   * Replace a manifest using HTTP PUT (full replace — removes keys not in payload).
   * Creates the resource if it doesn't exist yet.
   */
  async replaceManifest(
    kubeconfigContent: string,
    manifestYaml: string,
  ): Promise<any[]> {
    const client = this.objectApi(kubeconfigContent);
    const specs = k8s.loadAllYaml(manifestYaml);
    const results = [];

    for (const spec of specs) {
      if (!spec || Object.keys(spec).length === 0) continue;

      spec.metadata = spec.metadata || {};

      try {
        // Fetch existing resource to get the resourceVersion (required for replace)
        const existingRaw = await client.read(spec);
        const existingObj: any = (existingRaw as any).body ?? existingRaw;
        spec.metadata.resourceVersion = existingObj?.metadata?.resourceVersion;
        const replaceRaw = await client.replace(spec);
        const replaceObj: any = replaceRaw.body ?? replaceRaw;
        this.logger.log(
          `Replaced ${spec.kind}/${spec.metadata?.name} in namespace ${spec.metadata?.namespace || 'default'}`,
        );
        results.push(replaceObj);
      } catch (error) {
        if (this.httpCode(error) === 404) {
          // Resource doesn't exist yet — create it
          const createResponse = await client.create(spec);
          this.logger.log(
            `Created ${spec.kind}/${spec.metadata?.name} in namespace ${spec.metadata?.namespace || 'default'}`,
          );
          results.push(createResponse.body);
        } else {
          this.logger.error(
            `Failed to replace ${spec.kind}/${spec.metadata?.name}: ${error.message}`,
          );
          throw error;
        }
      }
    }

    return results;
  }

  /** Allocated nodePort of a Service's first port (undefined if not NodePort). */
  async getServiceNodePort(
    kubeconfigContent: string,
    namespace: string,
    name: string,
  ): Promise<number | undefined> {
    const kc = this.loadKubeconfig(kubeconfigContent);
    const api = kc.makeApiClient(k8s.CoreV1Api);
    const svc = await api.readNamespacedService({ name, namespace });
    return svc?.spec?.ports?.[0]?.nodePort;
  }

  /**
   * Delete a Kubernetes resource
   */
  async deleteResource(
    kubeconfigContent: string,
    kind: string,
    name: string,
    namespace: string = 'default',
  ): Promise<void> {
    const client = this.objectApi(kubeconfigContent);

    try {
      // Background, not the API's default: for a Job or CronJob the default
      // orphans the pods it created.
      await client.delete(
        {
          apiVersion: this.getApiVersionForKind(kind),
          kind,
          metadata: { name, namespace },
        },
        undefined,
        undefined,
        undefined,
        undefined,
        'Background',
      );
      this.logger.log(`Deleted ${kind}/${name} in namespace ${namespace}`);
    } catch (error) {
      if (this.httpCode(error) === 404) {
        this.logger.warn(`${kind}/${name} not found, skipping deletion`);
      } else {
        this.logger.error(`Failed to delete ${kind}/${name}: ${error.message}`);
        throw error;
      }
    }
  }

  /**
   * Get a Kubernetes resource
   */
  async getResource(
    kubeconfigContent: string,
    kind: string,
    name: string,
    namespace: string = 'default',
  ): Promise<any> {
    const client = this.objectApi(kubeconfigContent);

    try {
      const response = await client.read({
        apiVersion: this.getApiVersionForKind(kind),
        kind,
        metadata: { name, namespace },
      });
      return response;
    } catch (error) {
      if (this.httpCode(error) === 404) {
        return null;
      }
      this.logger.error(`Failed to get ${kind}/${name}: ${error.message}`);
      throw error;
    }
  }

  /**
   * Wait for a resource to be ready
   */
  async waitForReady(
    kubeconfigContent: string,
    kind: string,
    name: string,
    namespace: string = 'default',
    timeoutMs: number = 300000, // 5 minutes default
    roomSelector?: string,
    download?: ImageDownloadWait,
  ): Promise<boolean> {
    const startTime = Date.now();
    const checks = { nextEventCheck: startTime + EVENT_CHECK_INTERVAL_MS };
    let deadline = startTime + timeoutMs;
    const graceEnds = deadline + downloadGraceMs(roomSelector, download);

    for (;;) {
      if (Date.now() >= deadline) {
        const later = await this.downloadDeadline(
          kubeconfigContent,
          namespace,
          `${kind}/${name}`,
          graceEnds,
          roomSelector,
          download,
        );
        if (later === null) break;
        deadline = later;
      }
      const ready = await this.readyOnce(
        kubeconfigContent,
        kind,
        name,
        namespace,
        roomSelector,
        checks,
      );
      if (ready) return true;
      await this.sleep(READY_POLL_MS);
    }

    await this.throwIfRefusedInEvents(kubeconfigContent, kind, name, namespace);
    throw await this.readinessTimeout(
      kubeconfigContent,
      namespace,
      `${kind}/${name}`,
      Date.now() - startTime,
      timeoutMs,
      download ? roomSelector : undefined,
    );
  }

  /** One look at the resource: true when ready, a throw when it never will be, false to look again. */
  private async readyOnce(
    kubeconfigContent: string,
    kind: string,
    name: string,
    namespace: string,
    roomSelector: string | undefined,
    checks: { nextEventCheck: number },
  ): Promise<boolean> {
    try {
      const resource = await this.getResource(
        kubeconfigContent,
        kind,
        name,
        namespace,
      );

      if (!resource) {
        this.logger.debug(`${kind}/${name} not found yet, waiting...`);
        return false;
      }

      if (this.checkResourceReady(kind, resource)) {
        this.logger.log(`${kind}/${name} is ready`);
        return true;
      }

      // A refusal is not a slow start, and waiting out the timeout turns a
      // sentence Kubernetes already wrote into "it took too long".
      const refused = this.admissionFailureOn(resource);
      if (refused) {
        throw new AdmissionRefusedError(
          `${kind}/${name} cannot start: ${refused}`,
        );
      }

      await this.throwIfWaitingForRoom(
        kubeconfigContent,
        namespace,
        `${kind}/${name}`,
        roomSelector,
      );

      if (Date.now() >= checks.nextEventCheck) {
        checks.nextEventCheck = Date.now() + EVENT_CHECK_INTERVAL_MS;
        await this.throwIfRefusedInEvents(
          kubeconfigContent,
          kind,
          name,
          namespace,
        );
      }

      this.logger.debug(`${kind}/${name} not ready yet, waiting...`);
      return false;
    } catch (error) {
      if (error instanceof AdmissionRefusedError) throw error;
      if (error instanceof WaitingForRoomError) throw error;
      this.logger.error(
        `Error checking ${kind}/${name} readiness: ${error.message}`,
      );
      return false;
    }
  }

  private async throwIfWaitingForRoom(
    kubeconfigContent: string,
    namespace: string,
    workload: string,
    roomSelector: string | undefined,
  ): Promise<void> {
    if (!roomSelector) return;
    const pods = await this.listPodsByLabel(
      kubeconfigContent,
      namespace,
      roomSelector,
    );
    const waiting = pods.filter(
      (pod) => (roomWaitSeconds(pod) ?? -1) >= ROOM_SETTLE_SECONDS,
    );
    if (waiting.length) {
      throw new WaitingForRoomError(workload, waiting.length);
    }
  }

  /** The error a wait ends with, naming an image that never finished downloading. */
  private async readinessTimeout(
    kubeconfigContent: string,
    namespace: string,
    workload: string,
    elapsedMs: number,
    timeoutMs: number,
    downloadSelector: string | undefined,
  ): Promise<Error> {
    const arriving = downloadSelector
      ? await this.imagesDownloading(
          kubeconfigContent,
          namespace,
          downloadSelector,
        )
      : [];
    if (!arriving.length) {
      const fenced = downloadSelector
        ? fenceWaitProblem(
            await this.listPodsByLabel(
              kubeconfigContent,
              namespace,
              downloadSelector,
            ).catch(() => []),
          )
        : null;
      return new Error(
        fenced ??
          `Timeout waiting for ${workload} to be ready after ${timeoutMs}ms`,
      );
    }
    const minutes = Math.round(elapsedMs / 60_000);
    return new Error(
      `Timeout waiting for ${workload} to be ready after ${minutes} minutes: ${arriving.join(', ')} was still downloading, so the network of the server it runs on is slow or dropping requests. Try again later.`,
    );
  }

  /** A later deadline while an image is still on its way and the grace lasts, null otherwise. */
  private async downloadDeadline(
    kubeconfigContent: string,
    namespace: string,
    workload: string,
    graceEnds: number,
    selector: string | undefined,
    download: ImageDownloadWait | undefined,
  ): Promise<number | null> {
    if (!selector || !download || Date.now() >= graceEnds) return null;
    const images = await this.imagesDownloading(
      kubeconfigContent,
      namespace,
      selector,
    );
    if (!images.length) return null;
    this.logger.log(`${workload} is still downloading ${images.join(', ')}`);
    await download.onDownloading?.(images);
    return Math.min(graceEnds, Date.now() + DOWNLOAD_RECHECK_MS);
  }

  private async imagesDownloading(
    kubeconfigContent: string,
    namespace: string,
    selector: string,
  ): Promise<string[]> {
    try {
      const pods = await this.listPodsByLabel(
        kubeconfigContent,
        namespace,
        selector,
      );
      const images = new Set<string>();
      for (const pod of pods) {
        const podName = pod.metadata?.name;
        if (!podName) continue;
        const events = await this.listEventsFor(
          kubeconfigContent,
          namespace,
          podName,
        );
        for (const image of imagesStillDownloading(pod, events)) {
          images.add(image);
        }
      }
      return [...images];
    } catch (error) {
      this.logger.warn(
        `Could not tell whether an image is still downloading in ${namespace}: ${error.message}`,
      );
      return [];
    }
  }

  /**
   * A refusal Kubernetes only ever wrote in an event.
   *
   * A StatefulSet's `volumeClaimTemplate` is created by its controller, not by a
   * call of ours, so a ResourceQuota refusal lands as a `FailedCreate` event on
   * the StatefulSet and nowhere else — no condition to read, no call to fail.
   * A guest who has just reached their own storage ceiling would otherwise watch
   * the rollout time out and be given no reason at all.
   */
  private async throwIfRefusedInEvents(
    kubeconfigContent: string,
    kind: string,
    name: string,
    namespace: string,
  ): Promise<void> {
    const events = await this.listEventsFor(
      kubeconfigContent,
      namespace,
      name,
    ).catch(() => [] as k8s.CoreV1Event[]);

    const newestFirst = [...events].sort(
      (a, b) => timeOfEvent(b) - timeOfEvent(a),
    );
    for (const event of newestFirst) {
      if (event.type !== 'Warning') continue;
      const refusal = describeQuotaRefusal(event.message);
      if (refusal) {
        throw new AdmissionRefusedError(
          `${kind}/${name} cannot start: ${refusal.message}`,
        );
      }
    }
  }

  /**
   * Why a workload will never become ready, when Kubernetes has already said so.
   *
   * A Deployment whose ReplicaSet cannot create pods carries `ReplicaFailure`
   * with the reason inside it — a LimitRange maximum, a quota, a PodSecurity
   * refusal, a missing pull secret. Nothing read it, so readiness never became
   * true and the caller reported a timeout, which names no cause.
   *
   * The translation is the product's own; this only decides where to look, and
   * relays a message it cannot phrase rather than dropping a refusal.
   */
  private admissionFailureOn(resource: unknown): string | null {
    const status = (resource as { status?: { conditions?: unknown } })?.status;
    const conditions = (status?.conditions ?? []) as Array<{
      type?: string;
      status?: string;
      message?: string;
    }>;
    for (const condition of conditions) {
      if (condition.type !== 'ReplicaFailure' || condition.status !== 'True') {
        continue;
      }
      if (!condition.message) return 'its pods were refused';
      return (
        describeQuotaRefusal(condition.message)?.message ?? condition.message
      );
    }
    return null;
  }

  /**
   * Manually instantiate a Job from a CronJob's jobTemplate — the equivalent of
   * `kubectl create job --from=cronjob/<name>`. Returns the created Job name.
   */
  async createJobFromCronJob(
    kubeconfigContent: string,
    cronJobName: string,
    namespace: string,
  ): Promise<string> {
    const client = this.objectApi(kubeconfigContent);

    const read: any = await client.read({
      apiVersion: 'batch/v1',
      kind: 'CronJob',
      metadata: { name: cronJobName, namespace },
    });
    const cron = read?.body ?? read;
    const jobTemplate = cron?.spec?.jobTemplate;
    if (!jobTemplate?.spec) {
      throw new Error(`CronJob ${cronJobName} has no jobTemplate to run`);
    }

    const suffix = Date.now().toString(36).slice(-7);
    const jobName = `${cronJobName}-manual-${suffix}`.slice(0, 63);
    const job = {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: jobName,
        namespace,
        labels: {
          ...jobTemplate.metadata?.labels,
          'flui.cloud/manual-run': 'true',
        },
        annotations: { 'cronjob.kubernetes.io/instantiate': 'manual' },
      },
      spec: jobTemplate.spec,
    };

    await client.create(job as unknown as k8s.KubernetesObject);
    this.logger.log(
      `Created manual Job ${jobName} from CronJob ${cronJobName} in ${namespace}`,
    );
    return jobName;
  }

  /**
   * Get pod logs
   */
  async getPodLogs(
    kubeconfigContent: string,
    podName: string,
    namespace: string = 'default',
    containerName?: string,
    tailLines?: number,
    previous?: boolean,
    since?: Date | null,
  ): Promise<string> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);

    try {
      const response = await coreApi.readNamespacedPodLog({
        name: podName,
        namespace,
        container: containerName,
        tailLines,
        ...(previous ? { previous: true } : {}),
        ...(since
          ? {
              sinceSeconds: Math.max(
                1,
                Math.floor((Date.now() - since.getTime()) / 1000),
              ),
            }
          : {}),
      });
      return response as unknown as string;
    } catch (error) {
      this.logger.error(`Failed to get logs for ${podName}: ${error.message}`);
      throw error;
    }
  }

  /**
   * List resources by kind and namespace
   */
  async listResources(
    kubeconfigContent: string,
    kind: string,
    namespace: string = 'default',
    labelSelector?: string,
  ): Promise<any[]> {
    const { coreApi, appsApi, batchApi } =
      this.getKubeClient(kubeconfigContent);

    try {
      let response;

      switch (kind.toLowerCase()) {
        case 'pod':
        case 'pods':
          response = await coreApi.listNamespacedPod({
            namespace,
            labelSelector,
          });
          break;
        case 'service':
        case 'services':
          response = await coreApi.listNamespacedService({
            namespace,
            labelSelector,
          });
          break;
        case 'deployment':
        case 'deployments':
          response = await appsApi.listNamespacedDeployment({
            namespace,
            labelSelector,
          });
          break;
        case 'statefulset':
        case 'statefulsets':
          response = await appsApi.listNamespacedStatefulSet({
            namespace,
            labelSelector,
          });
          break;
        case 'configmap':
        case 'configmaps':
          response = await coreApi.listNamespacedConfigMap({
            namespace,
            labelSelector,
          });
          break;
        case 'secret':
        case 'secrets':
          response = await coreApi.listNamespacedSecret({
            namespace,
            labelSelector,
          });
          break;
        case 'persistentvolumeclaim':
        case 'persistentvolumeclaims':
          response = await coreApi.listNamespacedPersistentVolumeClaim({
            namespace,
            labelSelector,
          });
          break;
        case 'job':
        case 'jobs':
          response = await batchApi.listNamespacedJob({
            namespace,
            labelSelector,
          });
          break;
        default:
          throw new Error(`Unsupported resource kind: ${kind}`);
      }

      return response.items ?? response.body?.items ?? [];
    } catch (error) {
      this.logger.error(`Failed to list ${kind}: ${error.message}`);
      throw error;
    }
  }

  /**
   * The namespaces on a cluster, optionally narrowed by label.
   *
   * Cluster-scoped, so it does not fit `listResources`, which lists inside one
   * namespace. Flui stamps every namespace it creates with
   * `managed-by=flui-cloud` ({@link ensureNamespaceExists}), which is how a
   * caller can ask for "the namespaces Flui made" rather than guessing from a
   * name.
   */
  async listNamespaces(
    kubeconfigContent: string,
    labelSelector?: string,
  ): Promise<any[]> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      const response = await coreApi.listNamespace({ labelSelector });
      return response.items ?? [];
    } catch (error) {
      this.logger.warn(`Failed to list namespaces: ${error.message}`);
      return [];
    }
  }

  /**
   * List CRD resources (cert-manager Challenges, Orders, etc.) via KubernetesObjectApi.
   */
  async listCrdResources(
    kubeconfigContent: string,
    kind: string,
    namespace?: string,
    // A kind can live under more than one API group over its lifetime — Traefik
    // moved from `traefik.containo.us` to `traefik.io` — and the map below
    // holds one answer per kind. A caller that knows which group this cluster
    // actually serves says so instead of being told.
    apiVersionOverride?: string,
  ): Promise<any[]> {
    const client = this.objectApi(kubeconfigContent);

    try {
      const apiVersion = apiVersionOverride ?? this.getApiVersionForKind(kind);
      const response = await client.list(apiVersion, kind, namespace);
      const body = (response as any).body ?? response;
      return body.items ?? [];
    } catch (error) {
      this.logger.error(
        `Failed to list CRD ${kind} in ${namespace ?? 'all namespaces'}: ${error.message}`,
      );
      return [];
    }
  }

  /**
   * The same query across every namespace at once.
   *
   * Exists for sweeps that must find a marked object without being told where
   * to look — recovering a workload some earlier run left scaled down, when
   * the process that knew about it is gone. Walking namespaces one by one
   * would work and would cost a request per namespace on a cadence.
   */
  async listResourcesByLabelEverywhere(
    kubeconfigContent: string,
    kind: string,
    labelSelector: string,
  ): Promise<any[]> {
    const client = this.objectApi(kubeconfigContent);
    try {
      const response = await client.list(
        this.getApiVersionForKind(kind),
        kind,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        labelSelector,
      );
      const body = (response as any).body ?? response;
      return body.items ?? [];
    } catch (error) {
      if (this.httpCode(error) === 404) return [];
      this.logger.warn(
        `listResourcesByLabelEverywhere ${kind} (${labelSelector}) failed: ${error.message}`,
      );
      return [];
    }
  }

  async listResourcesByLabel(
    kubeconfigContent: string,
    kind: string,
    namespace: string,
    labelSelector: string,
  ): Promise<any[]> {
    const client = this.objectApi(kubeconfigContent);
    const apiVersion = this.getApiVersionForKind(kind);

    try {
      const response = await client.list(
        apiVersion,
        kind,
        namespace,
        undefined,
        undefined,
        undefined,
        undefined,
        labelSelector,
      );
      const body = (response as any).body ?? response;
      return body.items ?? [];
    } catch (error) {
      const code = this.httpCode(error);
      if (code === 404) return [];
      this.logger.warn(
        `listResourcesByLabel ${kind} (${labelSelector}) in ${namespace} failed: ${error.message}`,
      );
      return [];
    }
  }

  /**
   * The same listing for a caller that must tell "nothing there" from "could
   * not be read": every failure throws, except a kind this cluster does not
   * serve, which is nothing. Without a namespace it reads the whole cluster.
   */
  async listResourcesOrThrow(
    kubeconfigContent: string,
    kind: string,
    labelSelector: string,
    namespace?: string,
  ): Promise<any[]> {
    try {
      const response = await this.objectApi(kubeconfigContent).list(
        this.getApiVersionForKind(kind),
        kind,
        namespace,
        undefined,
        undefined,
        undefined,
        undefined,
        labelSelector || undefined,
      );
      const body = (response as any).body ?? response;
      return body.items ?? [];
    } catch (error) {
      if (this.httpCode(error) === 404 || isKindNotServed(error)) return [];
      throw error;
    }
  }

  /**
   * Get resource details including container specs (requests/limits) and replica info.
   * Returns structured data for Deployment, StatefulSet, DaemonSet.
   */
  async getResourceDetail(
    kubeconfigContent: string,
    kind: string,
    name: string,
    namespace: string = 'default',
  ): Promise<ResourceDetail | null> {
    const resource = await this.getResource(
      kubeconfigContent,
      kind,
      name,
      namespace,
    );
    if (!resource) return null;

    const detail: ResourceDetail = {
      replicas: {},
      containers: [],
      conditions: (resource.status?.conditions ?? []).map((c: any) => ({
        type: c.type,
        status: c.status,
        reason: c.reason ?? undefined,
        message: c.message ?? undefined,
      })),
    };

    switch (kind) {
      case 'Deployment':
      case 'StatefulSet': {
        detail.replicas = {
          desired: resource.spec?.replicas ?? 0,
          ready: resource.status?.readyReplicas ?? 0,
          available: resource.status?.availableReplicas ?? 0,
          unavailable: resource.status?.unavailableReplicas ?? 0,
          updated: resource.status?.updatedReplicas ?? 0,
        };
        break;
      }
      case 'DaemonSet': {
        detail.replicas = {
          desired: resource.status?.desiredNumberScheduled ?? 0,
          ready: resource.status?.numberReady ?? 0,
          available: resource.status?.numberAvailable ?? 0,
          unavailable: resource.status?.numberUnavailable ?? 0,
          updated: resource.status?.updatedNumberScheduled ?? 0,
        };
        break;
      }
    }

    const containers =
      resource.spec?.template?.spec?.containers ||
      resource.spec?.containers ||
      [];
    for (const c of containers) {
      detail.containers.push({
        name: c.name,
        image: c.image || '',
        requests: {
          cpu: c.resources?.requests?.cpu || null,
          memory: c.resources?.requests?.memory || null,
        },
        limits: {
          cpu: c.resources?.limits?.cpu || null,
          memory: c.resources?.limits?.memory || null,
        },
      });
    }

    return detail;
  }

  /**
   * Get pod-level CPU/memory usage from the Metrics API (metrics.k8s.io).
   * Requires metrics-server to be installed on the cluster.
   */
  async getPodMetrics(
    kubeconfigContent: string,
    namespace: string = 'default',
    labelSelector?: string,
  ): Promise<PodMetrics[]> {
    const kc = this.loadKubeconfig(kubeconfigContent);

    const metricsClient = new k8s.Metrics(kc);

    try {
      const metricsResponse = await metricsClient.getPodMetrics(namespace);
      let pods = metricsResponse.items || [];

      if (labelSelector) {
        const { coreApi } = this.getKubeClient(kubeconfigContent);
        const podList = await coreApi.listNamespacedPod({
          namespace,
          labelSelector,
        });
        const matchingNames = new Set(
          podList.items.map((p) => p.metadata?.name),
        );
        pods = pods.filter((p) => matchingNames.has(p.metadata?.name));
      }

      return pods.map((pod) => ({
        name: pod.metadata?.name || '',
        containers: (pod.containers || []).map((c) => ({
          name: c.name,
          usage: {
            cpu: c.usage?.cpu || '0',
            memory: c.usage?.memory || '0',
          },
        })),
      }));
    } catch (error) {
      if (this.httpCode(error) === 404 || error.message?.includes('metrics')) {
        this.logger.warn(
          'Metrics API not available (metrics-server may not be installed)',
        );
        return [];
      }
      this.logger.error(`Failed to get pod metrics: ${error.message}`);
      return [];
    }
  }

  /**
   * Read a single pod as V1Pod. Returns null if not found.
   */
  async readPod(
    kubeconfigContent: string,
    namespace: string,
    podName: string,
  ): Promise<k8s.V1Pod | null> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      return await coreApi.readNamespacedPod({ name: podName, namespace });
    } catch (error) {
      if (this.httpCode(error) === 404) return null;
      throw error;
    }
  }

  /**
   * List pods matching a label selector.
   */
  async listPodsByLabel(
    kubeconfigContent: string,
    namespace: string,
    labelSelector: string,
  ): Promise<k8s.V1Pod[]> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const response = await coreApi.listNamespacedPod({
      namespace,
      labelSelector,
    });
    return response.items ?? [];
  }

  /** False when it changed, or went, since it was read: then it was left alone. */
  async deletePodAsSeen(
    kubeconfigContent: string,
    namespace: string,
    { name, uid, resourceVersion }: k8s.V1ObjectMeta,
  ): Promise<boolean> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      await coreApi.deleteNamespacedPod({
        name,
        namespace,
        body: { preconditions: { uid, resourceVersion } },
      });
      return true;
    } catch (error) {
      if ([404, 409].includes(this.httpCode(error))) return false;
      throw error;
    }
  }

  /** The same for a Job. Its pods stay, and nothing makes others in their place. */
  async deleteJobAsSeen(
    kubeconfigContent: string,
    namespace: string,
    { name, uid, resourceVersion }: k8s.V1ObjectMeta,
  ): Promise<boolean> {
    const { batchApi } = this.getKubeClient(kubeconfigContent);
    try {
      await batchApi.deleteNamespacedJob({
        name,
        namespace,
        body: {
          propagationPolicy: 'Orphan',
          preconditions: { uid, resourceVersion },
        },
      });
      return true;
    } catch (error) {
      if ([404, 409].includes(this.httpCode(error))) return false;
      throw error;
    }
  }

  async listPodsEverywhere(
    kubeconfigContent: string,
    labelSelector: string,
  ): Promise<k8s.V1Pod[]> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const response = await coreApi.listPodForAllNamespaces({ labelSelector });
    return response.items ?? [];
  }

  async listDeploymentsEverywhere(
    kubeconfigContent: string,
    labelSelector: string,
  ): Promise<k8s.V1Deployment[]> {
    const { appsApi } = this.getKubeClient(kubeconfigContent);
    const response = await appsApi.listDeploymentForAllNamespaces({
      labelSelector,
    });
    return response.items ?? [];
  }

  /** Events naming this object, whatever kind it is (involvedObject.name). */
  async listEventsFor(
    kubeconfigContent: string,
    namespace: string,
    objectName: string,
  ): Promise<k8s.CoreV1Event[]> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const response = await coreApi.listNamespacedEvent({
      namespace,
      fieldSelector: `involvedObject.name=${objectName}`,
    });
    return response.items ?? [];
  }

  /** Every event the cluster still keeps for a namespace. */
  async listEvents(
    kubeconfigContent: string,
    namespace: string,
  ): Promise<k8s.CoreV1Event[]> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const response = await coreApi.listNamespacedEvent({ namespace });
    return response.items ?? [];
  }

  /**
   * Check whether a Secret exists in the namespace.
   */
  async checkSecretExists(
    kubeconfigContent: string,
    namespace: string,
    name: string,
  ): Promise<boolean> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      await coreApi.readNamespacedSecret({ name, namespace });
      return true;
    } catch (error) {
      if (this.httpCode(error) === 404) return false;
      throw error;
    }
  }

  /**
   * Check whether a ConfigMap exists in the namespace.
   */
  async checkConfigMapExists(
    kubeconfigContent: string,
    namespace: string,
    name: string,
  ): Promise<boolean> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      await coreApi.readNamespacedConfigMap({ name, namespace });
      return true;
    } catch (error) {
      if (this.httpCode(error) === 404) return false;
      throw error;
    }
  }

  /**
   * Watch pod events in a namespace filtered by label selector. Uses the
   * Kubernetes Watch API — events are delivered as they happen.
   *
   * Call `abortController.abort()` to stop the watch.
   */
  async watchPodEvents(
    kubeconfigContent: string,
    namespace: string,
    labelSelector: string,
    onEvent: (type: string, pod: k8s.V1Pod) => void | Promise<void>,
    abortController: AbortController,
  ): Promise<void> {
    const kc = this.loadKubeconfig(kubeconfigContent);
    const watch = new k8s.Watch(kc);

    const path = `/api/v1/namespaces/${namespace}/pods`;
    const req = await watch.watch(
      path,
      { labelSelector },
      (type: string, obj: k8s.V1Pod) => {
        try {
          const result = onEvent(type, obj);
          if (result instanceof Promise) {
            result.catch((err) =>
              this.logger.error(`watchPodEvents onEvent error: ${err.message}`),
            );
          }
        } catch (err) {
          this.logger.error(
            `watchPodEvents onEvent error: ${(err as Error).message}`,
          );
        }
      },
      (err) => {
        if (err && !abortController.signal.aborted) {
          this.logger.warn(
            `Pod watch closed with error in ${namespace}: ${err.message}`,
          );
        }
      },
    );

    abortController.signal.addEventListener('abort', () => {
      try {
        (req as { abort: () => void }).abort();
      } catch {
        /* noop */
      }
    });
  }

  /**
   * Discover which ConfigMaps and Secrets a workload uses via envFrom and env[].valueFrom.
   * Returns deduplicated lists of names.
   * Falls back to empty lists if the workload does not exist yet.
   */
  async getWorkloadEnvSources(
    kubeconfigContent: string,
    name: string,
    namespace: string = 'default',
    kind: string = 'Deployment',
  ): Promise<{ configMaps: string[]; secrets: string[] }> {
    const workload = await this.getResource(
      kubeconfigContent,
      kind,
      name,
      namespace,
    );
    if (!workload) {
      return { configMaps: [], secrets: [] };
    }

    const containers: any[] = workload.spec?.template?.spec?.containers ?? [];
    const configMapSet = new Set<string>();
    const secretSet = new Set<string>();

    for (const container of containers) {
      for (const source of container.envFrom ?? []) {
        if (source.configMapRef?.name)
          configMapSet.add(source.configMapRef.name);
        if (source.secretRef?.name) secretSet.add(source.secretRef.name);
      }
      for (const envVar of container.env ?? []) {
        if (envVar.valueFrom?.configMapKeyRef?.name)
          configMapSet.add(envVar.valueFrom.configMapKeyRef.name);
        if (envVar.valueFrom?.secretKeyRef?.name)
          secretSet.add(envVar.valueFrom.secretKeyRef.name);
      }
    }

    return {
      configMaps: Array.from(configMapSet),
      secrets: Array.from(secretSet),
    };
  }

  /**
   * Execute a command in a pod and return stdout.
   * Finds the first running pod matching the label selector.
   */
  /**
   * The pod with the labels, its own name, and its labels.
   *
   * Split out because a caller that already knows *which* pod it means — the
   * one holding a particular volume — must not be made to guess a selector
   * that happens to select it. Selecting by shape and hoping is how a command
   * meant for one replica lands on another.
   */
  async describePod(
    kubeconfigContent: string,
    namespace: string,
    podName: string,
  ): Promise<{ labels: Record<string, string>; container?: string } | null> {
    const pod = await this.getResource(
      kubeconfigContent,
      'Pod',
      podName,
      namespace,
    ).catch(() => null);
    if (!pod) return null;
    return {
      labels: (pod?.metadata?.labels ?? {}) as Record<string, string>,
      container: pod?.spec?.containers?.[0]?.name as string | undefined,
    };
  }

  async execInPod(
    kubeconfigContent: string,
    namespace: string,
    labelSelector: string,
    containerName: string,
    command: string[],
    /** Bypass the selector when the caller already knows the pod it means. */
    podNameOverride?: string,
  ): Promise<string> {
    const kc = this.loadKubeconfig(kubeconfigContent);

    const coreApi = kc.makeApiClient(k8s.CoreV1Api);
    const pods = podNameOverride
      ? {
          items: [
            await coreApi
              .readNamespacedPod({ name: podNameOverride, namespace })
              .catch(() => null),
          ].filter(Boolean),
        }
      : await coreApi.listNamespacedPod({ namespace, labelSelector });
    const pod = podNameOverride
      ? pods.items[0]
      : runningPodForDatabase(pods.items ?? []);
    if (!pod?.metadata?.name) {
      throw new Error(
        `No running pod found with selector "${labelSelector}" in namespace "${namespace}"`,
      );
    }

    const exec = new k8s.Exec(kc);
    return new Promise<string>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const stdoutStream = new Writable({
        write(chunk, _enc, cb) {
          stdout += chunk.toString();
          cb();
        },
      });
      const stderrStream = new Writable({
        write(chunk, _enc, cb) {
          stderr += chunk.toString();
          cb();
        },
      });
      exec
        .exec(
          namespace,
          pod.metadata.name,
          containerName,
          command,
          stdoutStream,
          stderrStream,
          null,
          false,
          (status) => {
            if (status?.status === 'Success') {
              resolve(stdout);
            } else {
              const detail = stderr.trim();
              const suffix = detail ? ' — ' + detail.slice(-500) : '';
              reject(
                new Error(
                  `exec failed: ${status?.message ?? 'unknown error'}${suffix}`,
                ),
              );
            }
          },
        )
        .catch(reject);
    });
  }

  /**
   * Streaming exec in a pod: pipe the command's stdout into `streams.stdout`, its stderr also into
   * `streams.stderr`, and/or feed `streams.stdin` to its stdin. Resolves on a Success exit, rejects
   * with stderr otherwise.
   * Unlike execInPod (which buffers all output into a string) this never holds the payload in
   * memory — required for logical DB dump (stdout → HTTP) and restore (HTTP → stdin).
   */
  async execStream(
    kubeconfigContent: string,
    namespace: string,
    labelSelector: string,
    command: string[],
    streams: {
      stdin?: Readable | null;
      stdout?: Writable | null;
      stderr?: Writable | null;
    },
    containerName?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const kc = this.loadKubeconfig(kubeconfigContent);
    const coreApi = kc.makeApiClient(k8s.CoreV1Api);
    const pods = await coreApi.listNamespacedPod({ namespace, labelSelector });
    const pod = runningPodForDatabase(pods.items ?? []);
    if (!pod?.metadata?.name) {
      throw new Error(
        `No running pod found with selector "${labelSelector}" in namespace "${namespace}"`,
      );
    }
    const container = containerName || pod.spec?.containers?.[0]?.name;
    if (!container) {
      throw new Error(`No container found in pod ${pod.metadata.name}`);
    }

    const exec = new k8s.Exec(kc);
    return new Promise<void>((resolve, reject) => {
      let stderr = '';
      const stderrStream = new Writable({
        write(chunk, _enc, cb) {
          stderr = (stderr + chunk.toString()).slice(-STDERR_KEPT);
          streams.stderr?.write(chunk);
          cb();
        },
        final(cb) {
          streams.stderr?.end();
          cb();
        },
      });
      exec
        .exec(
          namespace,
          pod.metadata!.name!,
          container,
          command,
          streams.stdout ?? null,
          stderrStream,
          streams.stdin ?? null,
          false,
          (status) => {
            if (status?.status === 'Success') {
              resolve();
            } else {
              const detail = stderr.trim();
              const suffix = detail ? ' — ' + detail.slice(-500) : '';
              reject(
                new Error(
                  `exec failed: ${status?.message ?? 'unknown error'}${suffix}`,
                ),
              );
            }
          },
        )
        .then((socket) => {
          // A closing handshake would still be sent everything on its way.
          const cut = () => {
            socket.terminate();
            reject(
              signal?.reason instanceof Error
                ? signal.reason
                : new Error('exec stopped'),
            );
          };
          if (signal?.aborted) cut();
          else signal?.addEventListener('abort', cut, { once: true });
        })
        .catch(reject);
    });
  }

  /**
   * Patch a Kubernetes Secret with new stringData entries.
   */
  async patchSecret(
    kubeconfigContent: string,
    namespace: string,
    name: string,
    stringData: Record<string, string>,
  ): Promise<void> {
    // A merge patch leaves last-applied-configuration alone: stamping it with
    // this partial Secret would read as drift against the deploy's desiredHash.
    try {
      await this.mergePatchObject(kubeconfigContent, {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name, namespace },
        stringData,
      });
      this.logger.log(`Secret ${name} patched in namespace ${namespace}`);
      return;
    } catch (error) {
      if (this.httpCode(error) !== 404) throw error;
    }

    const entries = Object.entries(stringData)
      .map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`)
      .join('\n');

    const manifest = [
      'apiVersion: v1',
      'kind: Secret',
      'metadata:',
      `  name: ${name}`,
      `  namespace: ${namespace}`,
      'stringData:',
      entries,
    ].join('\n');

    await this.applyManifest(kubeconfigContent, manifest);
    this.logger.log(`Secret ${name} patched in namespace ${namespace}`);
  }

  /** Rolling restart via the `restartedAt` annotation (`kubectl rollout restart <kind>/<name>`). */
  async restartWorkload(
    kubeconfigContent: string,
    kind: string,
    namespace: string,
    name: string,
    annotations: Record<string, string> = {},
    instead?: { containers: unknown[] | null; resourceVersion?: string },
  ): Promise<void> {
    const metadata = {
      annotations: {
        ...annotations,
        'kubectl.kubernetes.io/restartedAt': new Date().toISOString(),
      },
    };
    const target = { apiVersion: 'apps/v1', kind };
    if (instead?.containers) {
      // The client drops `$patch: delete`, so a strategic patch cannot take an
      // entry out of a list: the list goes whole, tied to the version it was read at.
      await this.mergePatchObject(kubeconfigContent, {
        ...target,
        metadata: { name, namespace, resourceVersion: instead.resourceVersion },
        spec: {
          template: { metadata, spec: { containers: instead.containers } },
        },
      });
    } else {
      await this.strategicPatchWorkload(kubeconfigContent, {
        ...target,
        metadata: { name, namespace },
        spec: { template: { metadata } },
      });
    }
    this.logger.log(
      `${kind} ${name} restart triggered in namespace ${namespace}`,
    );
  }

  /** Ties a workload to one machine by name, dropping a tie to the control plane. */
  async tieWorkloadToNode(
    kubeconfigContent: string,
    kind: 'Deployment' | 'StatefulSet',
    namespace: string,
    name: string,
    nodeName: string,
  ): Promise<void> {
    await this.strategicPatchWorkload(kubeconfigContent, {
      apiVersion: 'apps/v1',
      kind,
      metadata: { name, namespace },
      spec: {
        template: {
          spec: {
            nodeSelector: {
              'kubernetes.io/hostname': nodeName,
              'node-role.kubernetes.io/control-plane': null,
            },
          },
        },
      },
    });
  }

  /**
   * Finds the workloads that mount a PVC, with the replica count they are at.
   *
   * Resolved from the workloads rather than from the pods that mount the claim,
   * for two reasons: a workload already scaled to zero has no pods to walk, and
   * a StatefulSet's own volumes are minted from `volumeClaimTemplates` and named
   * `<template>-<set>-<ordinal>`, so they never appear in its pod spec at all —
   * matching on pod volumes alone would miss every database.
   */
  async findWorkloadsMountingPvc(
    kubeconfigContent: string,
    namespace: string,
    pvcName: string,
  ): Promise<
    Array<{
      kind: 'Deployment' | 'StatefulSet';
      name: string;
      replicas: number;
    }>
  > {
    const [deployments, statefulSets] = await Promise.all([
      this.listResources(kubeconfigContent, 'deployments', namespace),
      this.listResources(kubeconfigContent, 'statefulsets', namespace),
    ]);

    const mountsClaim = (workload: any): boolean =>
      (workload?.spec?.template?.spec?.volumes ?? []).some(
        (volume: any) => volume?.persistentVolumeClaim?.claimName === pvcName,
      );

    const owners: Array<{
      kind: 'Deployment' | 'StatefulSet';
      name: string;
      replicas: number;
    }> = [];

    for (const deployment of deployments) {
      const name = deployment?.metadata?.name;
      if (!name || !mountsClaim(deployment)) continue;
      owners.push({
        kind: 'Deployment',
        name,
        replicas: deployment?.spec?.replicas ?? 1,
      });
    }

    for (const set of statefulSets) {
      const name = set?.metadata?.name;
      if (!name) continue;
      const fromTemplate = (set?.spec?.volumeClaimTemplates ?? []).some(
        (template: any) => {
          const prefix = `${template?.metadata?.name}-${name}-`;
          return (
            pvcName.startsWith(prefix) &&
            /^\d+$/.test(pvcName.slice(prefix.length))
          );
        },
      );
      if (!fromTemplate && !mountsClaim(set)) continue;
      owners.push({
        kind: 'StatefulSet',
        name,
        replicas: set?.spec?.replicas ?? 1,
      });
    }

    return owners;
  }

  /**
   * Names the pods that could be writing to a PVC right now.
   *
   * Deliberately not the same question as {@link findWorkloadsMountingPvc}: a
   * workload's replica count says how many pods should exist, not how many are
   * holding the volume.
   *
   * Phases are excluded rather than included, which is the whole point. Only
   * `Succeeded` and `Failed` are terminal, and everything else can be writing:
   * a `Pending` pod is running its init containers, which is exactly when
   * `initdb`, a migration, or a recursive chown touches the volume; an
   * `Unknown` pod is one the kubelet cannot be reached about, and its container
   * usually keeps running — and keeps writing to the share — while the API
   * server says nothing is there. Filtering to `Running` reports zero writers
   * in both cases, which is the one wrong answer that matters here.
   */
  async findPodsMountingPvc(
    kubeconfigContent: string,
    namespace: string,
    pvcName: string,
  ): Promise<string[]> {
    const pods = await this.listResources(kubeconfigContent, 'pods', namespace);
    return pods
      .filter(
        (pod: any) =>
          !TERMINAL_POD_PHASES.has(pod?.status?.phase ?? '') &&
          (pod?.spec?.volumes ?? []).some(
            (volume: any) =>
              volume?.persistentVolumeClaim?.claimName === pvcName,
          ),
      )
      .map((pod: any) => pod?.metadata?.name as string)
      .filter((name): name is string => !!name);
  }

  /**
   * The pods holding a PVC, each with the controller that could scale it away.
   *
   * The owner walk goes one hop further than the pod's own `ownerReferences`
   * because a Deployment never owns its pods directly — a ReplicaSet sits in
   * between, and stopping at it would report every Deployment-backed pod as
   * something Flui cannot stop.
   */
  async findPodsMountingPvcDetailed(
    kubeconfigContent: string,
    namespace: string,
    pvcName: string,
  ): Promise<
    Array<{
      name: string;
      phase: string;
      ownerRootKind?: string;
      ownerRootName?: string;
    }>
  > {
    const pods = await this.listResources(kubeconfigContent, 'pods', namespace);
    const holders = pods.filter(
      (pod: any) =>
        !TERMINAL_POD_PHASES.has(pod?.status?.phase ?? '') &&
        (pod?.spec?.volumes ?? []).some(
          (volume: any) => volume?.persistentVolumeClaim?.claimName === pvcName,
        ),
    );

    const detailed = [];
    for (const pod of holders) {
      const owner = (pod?.metadata?.ownerReferences ?? [])[0];
      let ownerRootKind = owner?.kind as string | undefined;
      let ownerRootName = owner?.name as string | undefined;
      if (ownerRootKind === 'ReplicaSet' && ownerRootName) {
        const replicaSet = await this.getResource(
          kubeconfigContent,
          'ReplicaSet',
          ownerRootName,
          namespace,
        ).catch(() => null);
        const grandparent = (replicaSet?.metadata?.ownerReferences ?? [])[0];
        ownerRootKind = grandparent?.kind ?? ownerRootKind;
        ownerRootName = grandparent?.name ?? ownerRootName;
      }
      detailed.push({
        name: pod?.metadata?.name as string,
        phase: (pod?.status?.phase ?? '') as string,
        ownerRootKind,
        ownerRootName,
      });
    }
    return detailed;
  }

  /**
   * Read any object, cluster-scoped ones included (pass no namespace). Null
   * when it does not exist.
   */
  async readObject(
    kubeconfigContent: string,
    apiVersion: string,
    kind: string,
    name: string,
    namespace?: string,
  ): Promise<any> {
    const client = this.objectApi(kubeconfigContent);
    try {
      const res: any = await client.read({
        apiVersion,
        kind,
        metadata: namespace ? { name, namespace } : { name },
      } as k8s.KubernetesObject & { metadata: { name: string } });
      return res?.body ?? res;
    } catch (error) {
      if (this.httpCode(error) === 404) return null;
      throw error;
    }
  }

  /** A missing object is not an error. */
  async deleteObject(
    kubeconfigContent: string,
    apiVersion: string,
    kind: string,
    name: string,
    namespace?: string,
  ): Promise<void> {
    const client = this.objectApi(kubeconfigContent);
    try {
      await client.delete({
        apiVersion,
        kind,
        metadata: namespace ? { name, namespace } : { name },
      } as k8s.KubernetesObject);
    } catch (error) {
      if (this.httpCode(error) !== 404) throw error;
    }
  }

  /** JSON merge patch on any object: a null value removes the field. */
  async mergePatchObject(
    kubeconfigContent: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const client = this.objectApi(kubeconfigContent);
    await client.patch(
      patch as unknown as k8s.KubernetesObject,
      undefined,
      undefined,
      'flui-api',
      undefined,
      k8s.PatchStrategy.MergePatch,
    );
  }

  /**
   * Changes some keys of a ConfigMap and leaves the rest of the object as it
   * was; a null value removes the key. Never a replace: k3s keeps what it last
   * applied from the master manifests in the object's annotations, and an
   * object without them is rewritten from the file at the next k3s start.
   */
  async patchConfigMapData(
    kubeconfigContent: string,
    name: string,
    namespace: string,
    data: Record<string, string | null>,
  ): Promise<void> {
    await this.mergePatchObject(kubeconfigContent, {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name, namespace },
      data,
    });
  }

  /** RFC 6902 JSON patch on the status subresource of a namespaced custom object. */
  async jsonPatchObjectStatus(
    kubeconfigContent: string,
    ref: {
      apiVersion: string;
      plural: string;
      name: string;
      namespace: string;
    },
    operations: { op: string; path: string; value?: unknown }[],
  ): Promise<void> {
    const kc = this.loadKubeconfig(kubeconfigContent);
    const [group, version] = ref.apiVersion.split('/');
    await kc
      .makeApiClient(k8s.CustomObjectsApi)
      .patchNamespacedCustomObjectStatus({
        group,
        version,
        namespace: ref.namespace,
        plural: ref.plural,
        name: ref.name,
        body: operations,
        fieldManager: 'flui-api',
      });
  }

  /** Create an object as given, failing when it already exists. */
  async createObject(
    kubeconfigContent: string,
    object: Record<string, unknown>,
  ): Promise<void> {
    const client = this.objectApi(kubeconfigContent);
    await client.create(object as unknown as k8s.KubernetesObject);
  }

  /** Scale a workload (`kubectl scale <kind>/<name> --replicas=<n>`). */
  async scaleWorkload(
    kubeconfigContent: string,
    kind: string,
    namespace: string,
    name: string,
    replicas: number,
  ): Promise<void> {
    const patch = {
      apiVersion: 'apps/v1',
      kind,
      metadata: { name, namespace, ...NOT_PAUSED },
      spec: { replicas },
    };
    await this.strategicPatchWorkload(kubeconfigContent, patch);
    this.logger.log(
      `${kind} ${name} scaled to ${replicas} replica(s) in namespace ${namespace}`,
    );
  }

  /** Patch a single container's requests/limits (`kubectl set resources <kind>/<name> -c <container>`). */
  async patchWorkloadContainerResources(
    kubeconfigContent: string,
    kind: string,
    namespace: string,
    name: string,
    containerName: string,
    resources: {
      requests?: Record<string, string>;
      limits?: Record<string, string>;
    },
  ): Promise<void> {
    const patch = {
      apiVersion: 'apps/v1',
      kind,
      metadata: { name, namespace },
      spec: {
        template: {
          spec: { containers: [{ name: containerName, resources }] },
        },
      },
    };
    await this.strategicPatchWorkload(kubeconfigContent, patch);
    this.logger.log(
      `${kind} ${name} container ${containerName} resources patched in namespace ${namespace}`,
    );
  }

  /** Repoint a named pod-template volume to a different PVC. */
  async patchWorkloadVolumeClaimName(
    kubeconfigContent: string,
    kind: string,
    namespace: string,
    name: string,
    volumeName: string,
    claimName: string,
  ): Promise<void> {
    const patch = {
      apiVersion: 'apps/v1',
      kind,
      metadata: { name, namespace },
      spec: {
        template: {
          spec: {
            volumes: [
              { name: volumeName, persistentVolumeClaim: { claimName } },
            ],
          },
        },
      },
    };
    await this.strategicPatchWorkload(kubeconfigContent, patch);
    this.logger.log(
      `${kind} ${name} volume ${volumeName} repointed to PVC ${claimName} in namespace ${namespace}`,
    );
  }

  /** Apply a strategic-merge patch to an apps/v1 workload object. */
  private async strategicPatchWorkload(
    kubeconfigContent: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const client = this.objectApi(kubeconfigContent);
    await client.patch(
      patch as unknown as k8s.KubernetesObject,
      undefined,
      undefined,
      'flui-api',
      undefined,
      k8s.PatchStrategy.StrategicMergePatch,
    );
  }

  /**
   * Equivalent to `kubectl set image deployment/<name> <container>=<image> -n <ns>`.
   * Strategic merge patch only replaces the image of the named container,
   * leaving init containers, sidecars and other spec fields untouched.
   */
  /** Sets a container's whole argument list; strategic merge replaces arrays without a merge key. */
  async patchDeploymentContainerArgs(
    kubeconfigContent: string,
    namespace: string,
    deploymentName: string,
    containerName: string,
    args: string[],
  ): Promise<void> {
    const client = this.objectApi(kubeconfigContent);
    await client.patch(
      {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name: deploymentName, namespace },
        spec: {
          template: { spec: { containers: [{ name: containerName, args }] } },
        } as unknown as k8s.V1DeploymentSpec,
      } as k8s.V1Deployment,
      undefined,
      undefined,
      'flui-api',
      undefined,
      k8s.PatchStrategy.StrategicMergePatch,
    );
    this.logger.log(
      `Deployment ${deploymentName} container ${containerName} args updated in namespace ${namespace}`,
    );
  }

  async patchDeploymentContainerImage(
    kubeconfigContent: string,
    namespace: string,
    deploymentName: string,
    containerName: string,
    newImage: string,
  ): Promise<void> {
    const client = this.objectApi(kubeconfigContent);

    const patch: k8s.V1Deployment = {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: deploymentName, namespace },
      spec: {
        template: {
          spec: {
            containers: [{ name: containerName, image: newImage }],
          },
        },
      } as unknown as k8s.V1DeploymentSpec,
    };

    await client.patch(
      patch,
      undefined,
      undefined,
      'flui-api',
      undefined,
      k8s.PatchStrategy.StrategicMergePatch,
    );
    this.logger.log(
      `Deployment ${deploymentName} container ${containerName} image set to ${newImage} in namespace ${namespace}`,
    );
  }

  /**
   * Read the current image of a container in a Deployment.
   * Returns null if the deployment, container, or image is missing.
   */
  async getDeploymentContainerImage(
    kubeconfigContent: string,
    namespace: string,
    deploymentName: string,
    containerName: string,
  ): Promise<string | null> {
    const kc = this.loadKubeconfig(kubeconfigContent);
    const appsApi = kc.makeApiClient(k8s.AppsV1Api);
    try {
      const dep = await appsApi.readNamespacedDeployment({
        name: deploymentName,
        namespace,
      });
      const containers = dep.spec?.template?.spec?.containers ?? [];
      const c = containers.find((x) => x.name === containerName);
      return c?.image ?? null;
    } catch (err) {
      if (this.httpCode(err) === 404) return null;
      throw err;
    }
  }

  /**
   * Read a file from a PVC by running a temporary busybox pod.
   * The pod is deleted automatically after reading.
   * Use this for distroless containers that don't have shell utilities.
   */
  async readPvcFile(
    kubeconfigContent: string,
    namespace: string,
    pvcName: string,
    filePath: string,
  ): Promise<string> {
    const kc = this.loadKubeconfig(kubeconfigContent);
    const coreApi = kc.makeApiClient(k8s.CoreV1Api);

    const podName = `pvc-reader-${Date.now()}`;
    const podManifest: k8s.V1Pod = {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: podName, namespace },
      spec: {
        restartPolicy: 'Never',
        enableServiceLinks: false,
        // Use rancher-mirrored busybox — already cached on every K3s node, no pull needed
        volumes: [
          { name: 'pvc', persistentVolumeClaim: { claimName: pvcName } },
        ],
        // A local volume can live on the master, which master protection
        // taints; the reader has to follow the volume there.
        tolerations: [
          {
            key: 'node-role.kubernetes.io/control-plane',
            operator: 'Exists',
            effect: 'NoSchedule',
          },
          {
            key: 'node-role.kubernetes.io/master',
            operator: 'Exists',
            effect: 'NoSchedule',
          },
        ],
        containers: [
          {
            name: 'reader',
            image: NODE_PROBE_IMAGE,
            command: ['cat', filePath],
            volumeMounts: [{ name: 'pvc', mountPath: '/pvc' }],
          },
        ],
      },
    };

    try {
      await coreApi.createNamespacedPod({ namespace, body: podManifest });

      // Wait for pod to complete (max 60s)
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const pod = await coreApi.readNamespacedPod({
          name: podName,
          namespace,
        });
        const phase = pod.status?.phase;
        if (phase === 'Succeeded') break;
        if (phase === 'Failed') throw new Error(`Reader pod failed`);
        await this.sleep(2000);
      }

      // Read logs = stdout of cat command
      const logs = await coreApi.readNamespacedPodLog({
        name: podName,
        namespace,
        container: 'reader',
      });
      return typeof logs === 'string' ? logs : ((logs as any).body ?? '');
    } finally {
      await coreApi
        .deleteNamespacedPod({ name: podName, namespace })
        .catch(() => {});
    }
  }

  /** @deprecated Use getWorkloadEnvSources with kind='Deployment' */
  async getDeploymentEnvSources(
    kubeconfigContent: string,
    deploymentName: string,
    namespace: string = 'default',
  ): Promise<{ configMaps: string[]; secrets: string[] }> {
    return this.getWorkloadEnvSources(
      kubeconfigContent,
      deploymentName,
      namespace,
      'Deployment',
    );
  }

  /**
   * Delete a namespace and everything in it. Idempotent: a namespace that is
   * already gone (or already terminating) is success, because the caller is a
   * reaper that must be safe to run again.
   */
  async deleteNamespace(
    kubeconfigContent: string,
    namespace: string,
  ): Promise<void> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      await coreApi.deleteNamespace({ name: namespace });
      this.logger.log(`Namespace ${namespace} deletion requested`);
    } catch (error) {
      if (this.httpCode(error) === 404) {
        this.logger.debug(`Namespace ${namespace} already gone`);
        return;
      }
      throw error;
    }
  }

  /**
   * What is still there of a namespace asked to go, or null once nothing is:
   * the namespace itself while it terminates, then the volumes it had, which
   * are released after it and hold the disk until they are deleted.
   */
  async namespaceRemains(
    kubeconfigContent: string,
    namespace: string,
  ): Promise<string | null> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      await coreApi.readNamespace({ name: namespace });
      return 'namespace';
    } catch (error) {
      if (this.httpCode(error) !== 404) throw error;
    }
    const { items } = await coreApi.listPersistentVolume();
    const left = items.filter(
      (volume) => volume.spec?.claimRef?.namespace === namespace,
    ).length;
    return left > 0 ? `${left} volume(s)` : null;
  }

  /**
   * Ensure a Kubernetes namespace exists, creating it if needed.
   * Idempotent — safe to call before every deploy.
   */
  async ensureNamespaceExists(
    kubeconfigContent: string,
    namespace: string,
    labels: Record<string, string> = {},
  ): Promise<void> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);

    try {
      await coreApi.readNamespace({ name: namespace });
      this.logger.debug(`Namespace ${namespace} already exists`);
    } catch (error) {
      if (this.httpCode(error) !== 404) {
        throw error;
      }

      await coreApi.createNamespace({
        body: {
          apiVersion: 'v1',
          kind: 'Namespace',
          metadata: {
            name: namespace,
            labels: {
              [FLUI_NAMESPACE_LABEL]: FLUI_NAMESPACE_LABEL_VALUE,
              ...labels,
            },
          },
        },
      });
      this.logger.log(`Namespace ${namespace} created`);
    }
  }

  // Helper methods

  private getApiVersionForKind(kind: string): string {
    return apiVersionForKind(kind);
  }

  private checkResourceReady(kind: string, resource: any): boolean {
    switch (kind) {
      case 'Pod':
        return resource.status?.phase === 'Running';
      case 'Deployment':
      case 'StatefulSet': {
        const desired = resource.spec?.replicas ?? 0;
        const ready = resource.status?.readyReplicas ?? 0;
        const current = resource.status?.replicas ?? 0;
        const updated = resource.status?.updatedReplicas ?? 0;
        const available = resource.status?.availableReplicas ?? 0;
        const observedGen = resource.status?.observedGeneration ?? 0;
        const generation = resource.metadata?.generation ?? 0;
        if (desired === 0) return current === 0;
        return (
          observedGen >= generation &&
          updated === desired &&
          ready === desired &&
          available === desired &&
          current === updated
        );
      }
      case 'Job':
        return resource.status?.succeeded > 0;
      case 'Service':
        // Services are ready when they have endpoints (for LoadBalancer, check external IP)
        if (resource.spec?.type === 'LoadBalancer') {
          return resource.status?.loadBalancer?.ingress?.length > 0;
        }
        return true; // ClusterIP and NodePort are immediately ready
      default:
        // For unknown types, assume ready if status exists
        return !!resource.status;
    }
  }

  /**
   * Rewrite the kubeconfig server URL for an API run outside the cluster, where
   * the address the bootstrap seeder wrote (kubernetes.default.svc) does not
   * resolve. See {@link overrideKubeconfigServer} for the variables.
   */
  patchKubeconfigServer(kubeconfig: string): string {
    return overrideKubeconfigServer(kubeconfig);
  }

  /**
   * Normalises the HTTP status code from a @kubernetes/client-node error.
   * v1.x uses `error.code`; older versions used `error.statusCode`.
   */
  private httpCode(error: any): number | undefined {
    return error?.code ?? error?.statusCode;
  }

  /**
   * Poll until a Secret exists and is readable in the cluster.
   * Resolves as soon as the Secret is confirmed readable; throws on timeout.
   * Use this to guard operations that depend on a Secret being visible to
   * other controllers (e.g. cert-manager reading hetzner-secret before the
   * ClusterIssuer is applied).
   */
  async waitForSecret(
    kubeconfigContent: string,
    name: string,
    namespace: string,
    timeoutMs: number = 30000,
  ): Promise<void> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const POLL_INTERVAL_MS = 2000;
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      try {
        await coreApi.readNamespacedSecret({ name, namespace });
        this.logger.log(`Secret ${namespace}/${name} is ready`);
        return;
      } catch (error) {
        if (this.httpCode(error) === 404) {
          this.logger.debug(
            `Secret ${namespace}/${name} not found yet, retrying...`,
          );
          await this.sleep(POLL_INTERVAL_MS);
          continue;
        }
        throw error;
      }
    }

    throw new Error(
      `Secret ${namespace}/${name} not ready after ${timeoutMs}ms`,
    );
  }

  /**
   * The Secret's data, base64-decoded. Null when it does not exist — callers
   * that capture secrets for disaster recovery need "absent" and "unreadable"
   * to stay distinguishable, so this throws on anything that is not a 404.
   */
  async readSecretData(
    kubeconfigContent: string,
    name: string,
    namespace: string,
  ): Promise<Record<string, string> | null> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      const secret = await coreApi.readNamespacedSecret({ name, namespace });
      const data = (secret as { data?: Record<string, string> })?.data ?? {};
      return Object.fromEntries(
        Object.entries(data).map(([key, value]) => [
          key,
          Buffer.from(value, 'base64').toString('utf-8'),
        ]),
      );
    } catch (error) {
      if (this.httpCode(error) === 404) return null;
      throw error;
    }
  }

  /**
   * Returns true if the Secret exists in the cluster, false if not found.
   */
  async secretExists(
    kubeconfigContent: string,
    name: string,
    namespace: string,
  ): Promise<boolean> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      await coreApi.readNamespacedSecret({ name, namespace });
      return true;
    } catch (error) {
      if (this.httpCode(error) === 404) {
        return false;
      }
      throw error;
    }
  }

  // ─── Cluster resource capacity ───────────────────────────────────────────────

  /**
   * Sum allocatable CPU (millicores) and memory (Mi) across all READY nodes.
   * Uses node.status.allocatable which reflects what is schedulable after
   * OS and kubelet reserved resources.
   */
  async getNodeAllocatable(
    kubeconfigContent: string,
  ): Promise<{ cpu: number; memory: number }> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const nodes = await coreApi.listNode();
    let totalCpu = 0;
    let totalMemory = 0;

    for (const node of nodes.items ?? []) {
      // Only count nodes that are Ready
      const readyCondition = (node.status?.conditions ?? []).find(
        (c) => c.type === 'Ready',
      );
      if (readyCondition?.status !== 'True') continue;

      const allocatable = node.status?.allocatable ?? {};
      totalCpu += this.parseCpu(allocatable['cpu'] ?? '0');
      totalMemory += this.parseMemory(allocatable['memory'] ?? '0');
    }

    return { cpu: totalCpu, memory: totalMemory };
  }

  /**
   * Poll the Kubernetes API until the named node reports Ready=True or the
   * timeout expires. Used after a scale-node action (power_on) to confirm the
   * node rejoined the cluster.
   */
  async waitForNodeReady(
    kubeconfigContent: string,
    nodeName: string,
    timeoutMs = 300000,
    intervalMs = 5000,
  ): Promise<void> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const node = await coreApi.readNode({ name: nodeName });
        const ready = (node.status?.conditions ?? []).find(
          (c) => c.type === 'Ready',
        );
        if (ready?.status === 'True') return;
      } catch (err) {
        if (this.httpCode(err) !== 404) {
          this.logger.warn(
            `waitForNodeReady poll error on ${nodeName}: ${(err as Error).message}`,
          );
        }
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(
      `Node ${nodeName} did not reach Ready=True within ${Math.round(timeoutMs / 1000)}s`,
    );
  }

  async listNodes(kubeconfigContent: string): Promise<k8s.V1Node[]> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    return (await coreApi.listNode()).items ?? [];
  }

  /** The labels of every node, by node name. */
  async listNodeLabels(
    kubeconfigContent: string,
  ): Promise<Map<string, Record<string, string>>> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const nodes = (await coreApi.listNode()).items ?? [];
    return new Map(
      nodes
        .filter((node) => node.metadata?.name)
        .map((node) => [node.metadata!.name!, node.metadata?.labels ?? {}]),
    );
  }

  /** The annotations of every node, by node name. */
  async listNodeAnnotations(
    kubeconfigContent: string,
  ): Promise<Map<string, Record<string, string>>> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const nodes = (await coreApi.listNode()).items ?? [];
    return new Map(
      nodes
        .filter((node) => node.metadata?.name)
        .map((node) => [
          node.metadata!.name!,
          node.metadata?.annotations ?? {},
        ]),
    );
  }

  /** Adds labels to a node; labels not named are kept. */
  async addNodeLabels(
    kubeconfigContent: string,
    nodeName: string,
    labels: Record<string, string>,
  ): Promise<void> {
    await this.mergeNodeMetadata(kubeconfigContent, nodeName, { labels });
  }

  /** Adds annotations to a node; annotations not named are kept. */
  async addNodeAnnotations(
    kubeconfigContent: string,
    nodeName: string,
    annotations: Record<string, string>,
  ): Promise<void> {
    await this.mergeNodeMetadata(kubeconfigContent, nodeName, { annotations });
  }

  private async mergeNodeMetadata(
    kubeconfigContent: string,
    nodeName: string,
    metadata: {
      labels?: Record<string, string>;
      annotations?: Record<string, string>;
    },
  ): Promise<void> {
    const client = this.objectApi(kubeconfigContent);
    const patch = {
      apiVersion: 'v1',
      kind: 'Node',
      metadata: { name: nodeName, ...metadata },
    } as k8s.KubernetesObject;
    await client.patch(
      patch,
      undefined,
      undefined,
      'flui-api',
      undefined,
      k8s.PatchStrategy.MergePatch,
    );
  }

  /**
   * Mark a node unschedulable. Existing pods continue to run; new ones are
   * not placed on it. Used as a precaution before power-cycling a node during
   * scale-node operations.
   */
  async cordonNode(kubeconfigContent: string, nodeName: string): Promise<void> {
    await this.setNodeUnschedulable(kubeconfigContent, nodeName, true);
  }

  async uncordonNode(
    kubeconfigContent: string,
    nodeName: string,
  ): Promise<void> {
    await this.setNodeUnschedulable(kubeconfigContent, nodeName, false);
  }

  /** Closes a node to new pods, or opens it again, and notes who did. */
  async holdNode(
    kubeconfigContent: string,
    nodeName: string,
    annotation: string,
    held: boolean,
  ): Promise<void> {
    await this.setNodeUnschedulable(kubeconfigContent, nodeName, held, {
      [annotation]: held ? 'true' : null,
    });
  }

  private async setNodeUnschedulable(
    kubeconfigContent: string,
    nodeName: string,
    unschedulable: boolean,
    annotations?: Record<string, string | null>,
  ): Promise<void> {
    const client = this.objectApi(kubeconfigContent);
    const patch = {
      apiVersion: 'v1',
      kind: 'Node',
      metadata: { name: nodeName, annotations },
      spec: { unschedulable },
    } as k8s.KubernetesObject;
    await client.patch(
      patch,
      undefined,
      undefined,
      'flui-api',
      undefined,
      k8s.PatchStrategy.MergePatch,
    );
  }

  /**
   * Add/remove the control-plane NoSchedule taint on master node(s) via the
   * k8s API. Returns false when no control-plane node is found.
   */
  async setControlPlaneTaint(
    kubeconfigContent: string,
    apply: boolean,
  ): Promise<boolean> {
    const key = 'node-role.kubernetes.io/control-plane';
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const nodes = await coreApi.listNode();
    const masters = (nodes.items ?? []).filter((n) => {
      const labels = n.metadata?.labels ?? {};
      return (
        'node-role.kubernetes.io/control-plane' in labels ||
        'node-role.kubernetes.io/master' in labels
      );
    });
    if (masters.length === 0) return false;

    const client = this.objectApi(kubeconfigContent);
    for (const node of masters) {
      const name = node.metadata?.name;
      if (!name) continue;
      const without = (node.spec?.taints ?? []).filter((t) => t.key !== key);
      const taints = apply
        ? [...without, { key, effect: 'NoSchedule' }]
        : without;
      const patch = {
        apiVersion: 'v1',
        kind: 'Node',
        metadata: { name },
        spec: { taints },
      } as k8s.KubernetesObject;
      await client.patch(
        patch,
        undefined,
        undefined,
        'flui-api',
        undefined,
        k8s.PatchStrategy.MergePatch,
      );
    }
    return true;
  }

  /**
   * Sum resource requests (CPU in millicores, memory in Mi) across all
   * containers in Running pods across all namespaces, and in each of them.
   * `waiting` is the same for pods that have not started, in no other figure.
   */
  async getPodResourceRequests(kubeconfigContent: string): Promise<{
    cpu: number;
    memory: number;
    byNamespace: Record<string, { cpu: number; memory: number }>;
    waiting: Record<string, { cpu: number; memory: number }>;
  }> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const pods = await coreApi.listPodForAllNamespaces();
    let totalCpu = 0;
    let totalMemory = 0;
    const byNamespace: Record<string, { cpu: number; memory: number }> = {};
    const waiting: typeof byNamespace = {};

    for (const pod of pods.items ?? []) {
      const running = pod.status?.phase === 'Running';
      const waits =
        pod.status?.phase === 'Pending' && !pod.metadata?.deletionTimestamp;
      if (!running && !waits) continue;
      const own = ((running ? byNamespace : waiting)[
        pod.metadata?.namespace ?? ''
      ] ??= {
        cpu: 0,
        memory: 0,
      });
      for (const container of pod.spec?.containers ?? []) {
        const requests = container.resources?.requests ?? {};
        const cpu = this.parseCpu(requests['cpu'] ?? '0');
        const memory = this.parseMemory(requests['memory'] ?? '0');
        if (running) {
          totalCpu += cpu;
          totalMemory += memory;
        }
        own.cpu += cpu;
        own.memory += memory;
      }
    }

    return { cpu: totalCpu, memory: totalMemory, byNamespace, waiting };
  }

  /**
   * Returns allocatable and currently-requested resources on the master
   * (control-plane) node. Used to gate scheduling of pods that are pinned
   * to the master via `persistenceScope=dedicated`. CPU in millicores, memory in Mi.
   */
  async getMasterNodeCapacity(kubeconfigContent: string): Promise<{
    nodeName: string;
    allocatable: { cpu: number; memory: number };
    requested: { cpu: number; memory: number };
  } | null> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const nodes = await coreApi.listNode();
    const master = (nodes.items ?? []).find((n) => {
      const labels = n.metadata?.labels ?? {};
      return (
        labels['node-role.kubernetes.io/control-plane'] === 'true' ||
        labels['node-role.kubernetes.io/master'] === 'true' ||
        'node-role.kubernetes.io/control-plane' in labels ||
        'node-role.kubernetes.io/master' in labels
      );
    });
    if (!master) return null;
    return this.getNodeCapacityByName(
      kubeconfigContent,
      master.metadata?.name ?? '',
    );
  }

  /**
   * Allocatable + currently-requested resources on a specific node by name.
   * Returns null if the node is not found. Used by placement prechecks for
   * `persistenceScope=dedicated` apps that may target the master or a
   * specific worker.
   */
  async getNodeCapacityByName(
    kubeconfigContent: string,
    nodeName: string,
  ): Promise<{
    nodeName: string;
    allocatable: { cpu: number; memory: number };
    requested: { cpu: number; memory: number };
  } | null> {
    if (!nodeName) return null;
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const nodes = await coreApi.listNode();
    const node = (nodes.items ?? []).find((n) => n.metadata?.name === nodeName);
    if (!node) return null;

    const alloc = node.status?.allocatable ?? {};
    const allocatable = {
      cpu: this.parseCpu(alloc['cpu'] ?? '0'),
      memory: this.parseMemory(alloc['memory'] ?? '0'),
    };

    const pods = await coreApi.listPodForAllNamespaces();
    let cpuReq = 0;
    let memReq = 0;
    for (const pod of pods.items ?? []) {
      if (pod.spec?.nodeName !== nodeName) continue;
      const phase = pod.status?.phase;
      if (phase !== 'Running' && phase !== 'Pending') continue;
      for (const container of pod.spec?.containers ?? []) {
        const requests = container.resources?.requests ?? {};
        cpuReq += this.parseCpu(requests['cpu'] ?? '0');
        memReq += this.parseMemory(requests['memory'] ?? '0');
      }
    }
    return {
      nodeName,
      allocatable,
      requested: { cpu: cpuReq, memory: memReq },
    };
  }

  /**
   * Allocatable, requested and free resources for every READY worker node
   * (nodes without the control-plane/master label). CPU in millicores, mem Mi.
   */
  async listWorkerNodeCapacities(kubeconfigContent: string): Promise<
    Array<{
      nodeName: string;
      allocatable: { cpu: number; memory: number };
      requested: { cpu: number; memory: number };
      free: { cpu: number; memory: number };
    }>
  > {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const nodes = await coreApi.listNode();
    const pods = await coreApi.listPodForAllNamespaces();

    return (nodes.items ?? [])
      .filter((n) => this.isReadyWorker(n))
      .map((node) => {
        const nodeName = node.metadata?.name ?? '';
        const alloc = node.status?.allocatable ?? {};
        const allocatable = {
          cpu: this.parseCpu(alloc['cpu'] ?? '0'),
          memory: this.parseMemory(alloc['memory'] ?? '0'),
        };
        const requested = this.sumPodRequestsOnNode(pods.items ?? [], nodeName);
        return {
          nodeName,
          allocatable,
          requested,
          free: {
            cpu: allocatable.cpu - requested.cpu,
            memory: allocatable.memory - requested.memory,
          },
        };
      });
  }

  /**
   * Every node with whether it is ready, whether a ready ingress proxy pod
   * (Traefik, which listens on 80/443 of its node) runs on it, and the external
   * addresses Kubernetes knows for it. Read live from the cluster only: the
   * question is where traffic can enter now.
   */
  async listIngressNodeStates(kubeconfigContent: string): Promise<
    Array<{
      name: string;
      ready: boolean;
      servesIngress: boolean;
      externalIps: string[];
    }>
  > {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const [nodes, proxies] = await Promise.all([
      coreApi.listNode(),
      coreApi.listNamespacedPod({
        namespace: 'kube-system',
        labelSelector: 'app.kubernetes.io/name=traefik',
      }),
    ]);
    const proxyNodes = new Set(
      (proxies.items ?? [])
        .filter((pod) =>
          (pod.status?.conditions ?? []).some(
            (c) => c.type === 'Ready' && c.status === 'True',
          ),
        )
        .map((pod) => pod.spec?.nodeName)
        .filter((name): name is string => !!name),
    );
    return (nodes.items ?? [])
      .filter((node) => !!node.metadata?.name)
      .map((node) => {
        const name = node.metadata!.name!;
        return {
          name,
          ready: (node.status?.conditions ?? []).some(
            (c) => c.type === 'Ready' && c.status === 'True',
          ),
          servesIngress: proxyNodes.has(name),
          externalIps: (node.status?.addresses ?? [])
            .filter((a) => a.type === 'ExternalIP')
            .map((a) => a.address),
        };
      });
  }

  /**
   * For each volume claimed in `namespace`, the node its volume is bound to,
   * or null when the volume can be used from any node.
   */
  async listVolumeNodeBindings(
    kubeconfigContent: string,
    namespace: string,
  ): Promise<Array<{ claimName: string; node: string | null }>> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const volumes = await coreApi.listPersistentVolume();
    return (volumes.items ?? [])
      .filter((pv) => pv.spec?.claimRef?.namespace === namespace)
      .map((pv) => {
        const hostnames = (
          pv.spec?.nodeAffinity?.required?.nodeSelectorTerms ?? []
        )
          .flatMap((term) => term.matchExpressions ?? [])
          .filter(
            (e) => e.key === 'kubernetes.io/hostname' && e.operator === 'In',
          )
          .flatMap((e) => e.values ?? []);
        return {
          claimName: pv.spec?.claimRef?.name ?? '',
          node: hostnames[0] ?? null,
        };
      })
      .filter((binding) => binding.claimName !== '');
  }

  /** The cluster DNS (K3s' `coredns` Deployment): its replica count and whether it spreads across nodes. */
  async readClusterDns(kubeconfigContent: string): Promise<{
    replicas: number;
    spreadAcrossNodes: boolean;
    spreadAcrossZones: boolean;
    /** Locations of the nodes running a ready copy. */
    podZones: string[];
    /** Locations with a ready node that takes workloads. */
    readyZones: string[];
    respreadAt?: string;
  } | null> {
    const { appsApi, coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      const deployment = await appsApi.readNamespacedDeployment({
        name: 'coredns',
        namespace: 'kube-system',
      });
      const constraints =
        deployment.spec?.template?.spec?.topologySpreadConstraints ?? [];
      const [nodes, pods] = await Promise.all([
        coreApi.listNode(),
        coreApi.listNamespacedPod({
          namespace: 'kube-system',
          labelSelector: 'k8s-app=kube-dns',
        }),
      ]);
      const zoneOf = new Map(
        (nodes.items ?? []).map((n) => [
          n.metadata?.name,
          n.metadata?.labels?.[TOPOLOGY_ZONE_LABEL],
        ]),
      );
      const ready = (conditions?: Array<{ type: string; status: string }>) =>
        (conditions ?? []).some(
          (c) => c.type === 'Ready' && c.status === 'True',
        );
      return {
        replicas: deployment.spec?.replicas ?? 1,
        spreadAcrossNodes: constraints.some(
          (c) => c.topologyKey === 'kubernetes.io/hostname',
        ),
        spreadAcrossZones: constraints.some(
          (c) => c.topologyKey === TOPOLOGY_ZONE_LABEL,
        ),
        podZones: (pods.items ?? [])
          .filter((p) => ready(p.status?.conditions))
          .map((p) => zoneOf.get(p.spec?.nodeName))
          .filter((z): z is string => !!z),
        readyZones: [
          ...new Set(
            (nodes.items ?? [])
              .filter(
                (n) =>
                  ready(n.status?.conditions) &&
                  !n.spec?.unschedulable &&
                  !(n.spec?.taints ?? []).some(
                    (t) => t.effect === 'NoSchedule',
                  ),
              )
              .map((n) => n.metadata?.labels?.[TOPOLOGY_ZONE_LABEL])
              .filter((z): z is string => !!z),
          ),
        ],
        respreadAt: deployment.metadata?.annotations?.[DNS_RESPREAD_ANNOTATION],
      };
    } catch (err) {
      if ((err as { code?: number })?.code === 404) return null;
      throw err;
    }
  }

  /**
   * Runs the cluster DNS as `replicas` copies placed on different nodes, and in
   * different locations, when they can be: losing one node, or a location,
   * does not take name resolution with it. The volume engine finds its own
   * controller by name, so a location that held every copy also held up
   * every volume that had to move.
   */
  async spreadClusterDns(
    kubeconfigContent: string,
    replicas: number,
  ): Promise<void> {
    const client = this.objectApi(kubeconfigContent);
    await client.patch(
      {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name: 'coredns', namespace: 'kube-system' },
        spec: {
          replicas,
          template: {
            spec: {
              topologySpreadConstraints: [
                {
                  maxSkew: 1,
                  topologyKey: TOPOLOGY_ZONE_LABEL,
                  whenUnsatisfiable: 'ScheduleAnyway',
                  labelSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
                },
                {
                  maxSkew: 1,
                  topologyKey: 'kubernetes.io/hostname',
                  whenUnsatisfiable: 'ScheduleAnyway',
                  labelSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
                },
              ],
            },
          },
        } as unknown as k8s.V1DeploymentSpec,
      } as k8s.V1Deployment,
      undefined,
      undefined,
      'flui-api',
      undefined,
      k8s.PatchStrategy.StrategicMergePatch,
    );
  }

  /**
   * Restarts the cluster DNS one copy at a time, so the scheduler places the
   * copies again: a spread rule only applies when a copy is placed, and copies
   * placed before the nodes said where they are stay where they landed.
   */
  async respreadClusterDns(
    kubeconfigContent: string,
    at: string,
  ): Promise<void> {
    await this.objectApi(kubeconfigContent).patch(
      {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: {
          name: 'coredns',
          namespace: 'kube-system',
          annotations: { [DNS_RESPREAD_ANNOTATION]: at },
        },
        spec: {
          template: {
            metadata: {
              annotations: { 'kubectl.kubernetes.io/restartedAt': at },
            },
          },
        } as unknown as k8s.V1DeploymentSpec,
      } as k8s.V1Deployment,
      undefined,
      undefined,
      'flui-api',
      undefined,
      k8s.PatchStrategy.StrategicMergePatch,
    );
  }

  /**
   * Runs one short shell command on a given node, with the node's
   * `hostDir` mounted at `/host`, and returns what it printed. Pinned with
   * `nodeName`, so it runs there even on a master that refuses ordinary
   * workloads. Uses the busybox image K3s already keeps on every node.
   */
  async runOnNode(
    kubeconfigContent: string,
    nodeName: string,
    hostDir: string,
    script: string,
  ): Promise<string> {
    return this.runImageOnNode(kubeconfigContent, nodeName, {
      image: NODE_PROBE_IMAGE,
      command: ['sh', '-c', script],
      hostDir,
      mountPath: '/host',
    });
  }

  /**
   * Runs one container to completion on a given node and returns what it
   * printed, for images without a shell. With `hostNetwork` it reaches what
   * the node only serves on its loopback, and measures the node's own links.
   */
  async runImageOnNode(
    kubeconfigContent: string,
    nodeName: string,
    run: {
      image: string;
      command: string[];
      hostDir?: string;
      mountPath?: string;
      hostNetwork?: boolean;
    },
  ): Promise<string> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    const namespace = 'kube-system';
    await this.clearFinishedProbes(coreApi, namespace).catch(() => undefined);
    const podName = `flui-node-probe-${randomBytes(4).toString('hex')}`;
    await coreApi.createNamespacedPod({
      namespace,
      body: {
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: {
          name: podName,
          namespace,
          labels: {
            'managed-by': 'flui-cloud',
            'flui.cloud/node-probe': 'true',
          },
        },
        spec: {
          nodeName,
          restartPolicy: 'Never',
          enableServiceLinks: false,
          hostNetwork: run.hostNetwork ?? false,
          tolerations: [{ operator: 'Exists' }],
          volumes: run.hostDir
            ? [{ name: 'host', hostPath: { path: run.hostDir } }]
            : [],
          containers: [
            {
              name: 'probe',
              image: run.image,
              command: run.command,
              volumeMounts: run.hostDir
                ? [{ name: 'host', mountPath: run.mountPath ?? '/host' }]
                : [],
            },
          ],
        },
      },
    });
    try {
      const deadline = Date.now() + 60_000;
      for (;;) {
        const pod = await coreApi.readNamespacedPod({
          name: podName,
          namespace,
        });
        const phase = pod.status?.phase;
        if (phase === 'Succeeded') break;
        if (phase === 'Failed') throw new Error(`probe on ${nodeName} failed`);
        if (Date.now() > deadline) {
          throw new Error(`probe on ${nodeName} did not finish in 60s`);
        }
        await this.sleep(2000);
      }
      const logs = await coreApi.readNamespacedPodLog({
        name: podName,
        namespace,
        container: 'probe',
      });
      return typeof logs === 'string' ? logs : ((logs as any).body ?? '');
    } finally {
      await coreApi
        .deleteNamespacedPod({ name: podName, namespace })
        .catch(() => undefined);
    }
  }

  /**
   * A bare pod has no time-to-live, so a probe whose own clean-up never ran (the
   * API restarted, or the delete failed) stays as a finished pod for good. Each
   * new probe clears the finished ones older than a few minutes.
   */
  private async clearFinishedProbes(
    coreApi: k8s.CoreV1Api,
    namespace: string,
    now = Date.now(),
  ): Promise<number> {
    const list = await coreApi.listNamespacedPod({
      namespace,
      labelSelector: 'flui.cloud/node-probe=true',
    });
    const before = now - 10 * 60_000;
    let cleared = 0;
    for (const pod of list.items ?? []) {
      const name = pod.metadata?.name;
      const phase = pod.status?.phase;
      const created = pod.metadata?.creationTimestamp
        ? new Date(pod.metadata.creationTimestamp).getTime()
        : now;
      if (!name || created > before) continue;
      if (phase !== 'Succeeded' && phase !== 'Failed') continue;
      await coreApi
        .deleteNamespacedPod({ name, namespace })
        .then(() => (cleared += 1))
        .catch(() => undefined);
    }
    return cleared;
  }

  /** Every object of a kind in every namespace; empty when the kind is not installed. */
  async listObjectsEverywhere(
    kubeconfigContent: string,
    apiVersion: string,
    kind: string,
  ): Promise<any[]> {
    const client = this.objectApi(kubeconfigContent);
    try {
      const response = await client.list(apiVersion, kind);
      const body = (response as any).body ?? response;
      return body.items ?? [];
    } catch (error) {
      if (this.httpCode(error) === 404) return [];
      throw error;
    }
  }

  /** The kubelet's own summary of a node (`stats/summary`), as it publishes it; null when the node does not answer. */
  async nodeStatsSummary(
    kubeconfigContent: string,
    nodeName: string,
  ): Promise<unknown> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      const raw: unknown = await coreApi.connectGetNodeProxyWithPath({
        name: nodeName,
        path: 'stats/summary',
      });
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return null;
    }
  }

  /** The kubelet's per-container figures of a node (`metrics/cadvisor`), as text; null when the node does not answer. */
  async nodeContainerFigures(
    kubeconfigContent: string,
    nodeName: string,
  ): Promise<string | null> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      const raw: unknown = await coreApi.connectGetNodeProxyWithPath({
        name: nodeName,
        path: 'metrics/cadvisor',
      });
      return typeof raw === 'string' ? raw : null;
    } catch {
      return null;
    }
  }

  /** One key of a ConfigMap's data, or null when the ConfigMap or the key is missing. */
  async readConfigMapKey(
    kubeconfigContent: string,
    namespace: string,
    name: string,
    key: string,
  ): Promise<string | null> {
    const { coreApi } = this.getKubeClient(kubeconfigContent);
    try {
      const cm = await coreApi.readNamespacedConfigMap({ name, namespace });
      return cm.data?.[key] ?? null;
    } catch (err) {
      if (this.httpCode(err) === 404) return null;
      throw err;
    }
  }

  async writeConfigMapKey(
    kubeconfigContent: string,
    namespace: string,
    name: string,
    key: string,
    value: string,
  ): Promise<void> {
    const client = this.objectApi(kubeconfigContent);
    await client.patch(
      {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: { name, namespace },
        data: { [key]: value },
      } as k8s.V1ConfigMap,
      undefined,
      undefined,
      'flui-api',
      undefined,
      k8s.PatchStrategy.StrategicMergePatch,
    );
  }

  private isReadyWorker(node: k8s.V1Node): boolean {
    const labels = node.metadata?.labels ?? {};
    if (
      'node-role.kubernetes.io/control-plane' in labels ||
      'node-role.kubernetes.io/master' in labels
    ) {
      return false;
    }
    if (!node.metadata?.name) return false;
    const ready = (node.status?.conditions ?? []).find(
      (c) => c.type === 'Ready',
    );
    return ready?.status === 'True';
  }

  private sumPodRequestsOnNode(
    pods: k8s.V1Pod[],
    nodeName: string,
  ): { cpu: number; memory: number } {
    let cpu = 0;
    let memory = 0;
    for (const pod of pods) {
      if (pod.spec?.nodeName !== nodeName) continue;
      const phase = pod.status?.phase;
      if (phase !== 'Running' && phase !== 'Pending') continue;
      for (const container of pod.spec?.containers ?? []) {
        const requests = container.resources?.requests ?? {};
        cpu += this.parseCpu(requests['cpu'] ?? '0');
        memory += this.parseMemory(requests['memory'] ?? '0');
      }
    }
    return { cpu, memory };
  }

  /**
   * Parse a Kubernetes CPU string to millicores.
   * Examples: "250m" → 250, "2" → 2000, "0.5" → 500
   */
  parseCpu(value: string): number {
    if (!value) return 0;
    if (value.endsWith('m')) {
      return Number.parseInt(value.slice(0, -1), 10) || 0;
    }
    if (value.endsWith('n')) {
      return Math.round((Number.parseFloat(value) || 0) / 1_000_000);
    }
    if (value.endsWith('u')) {
      return Math.round((Number.parseFloat(value) || 0) / 1_000);
    }
    return Math.round((Number.parseFloat(value) || 0) * 1000);
  }

  /**
   * Parse a Kubernetes memory string to mebibytes (Mi).
   * Examples: "512Mi" → 512, "1Gi" → 1024, "1073741824" → 1024 (bytes)
   */
  parseMemory(value: string): number {
    if (!value) return 0;
    if (value.endsWith('Ki'))
      return Math.round(Number.parseInt(value, 10) / 1024);
    if (value.endsWith('Mi')) return Number.parseInt(value, 10) || 0;
    if (value.endsWith('Gi'))
      return Math.round((Number.parseFloat(value) || 0) * 1024);
    if (value.endsWith('Ti'))
      return Math.round((Number.parseFloat(value) || 0) * 1024 * 1024);
    if (value.endsWith('K'))
      return Math.round(Number.parseInt(value, 10) / 1024);
    if (value.endsWith('M')) return Number.parseInt(value, 10) || 0;
    if (value.endsWith('G'))
      return Math.round((Number.parseFloat(value) || 0) * 954); // 1e9 / 1048576
    if (value.endsWith('m'))
      return Math.round(
        (Number.parseInt(value, 10) || 0) / 1000 / (1024 * 1024),
      );
    // Plain bytes
    return Math.round((Number.parseInt(value, 10) || 0) / (1024 * 1024));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
