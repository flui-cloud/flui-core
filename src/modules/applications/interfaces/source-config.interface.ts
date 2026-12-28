import { FrameworkType } from '../../frameworks/framework-core/enums/framework-type.enum';
import { BuildMode } from '../../frameworks/framework-core/enums/build-stage.enum';
import type { InstanceRuntime } from '../utils/runtime-rules';

export interface DockerImageSourceConfig {
  type: 'docker_image';
  imageRef: string;
  pullPolicy?: 'Always' | 'IfNotPresent' | 'Never';
}

export interface GitBuildSourceConfig {
  type: 'git_build';
  repositoryId?: string;
  branch: string;
  gitUrl?: string;
  commitSha?: string;
  framework?: FrameworkType;
  buildMode?: BuildMode;
  dockerfile?: string;
  /**
   * Monorepo image segment: the GHCR package is `{repoName}/{subPath}` (not just
   * `{repoName}`). Set at deploy time when the manifest builds from a subdirectory.
   * The build watcher must include it when composing the rollout imageRef.
   */
  subPath?: string;
  buildPlan?: Record<string, string>;
  lastBuildJobId?: string;
}

export interface HelmChartSourceConfig {
  type: 'helm_chart';
  repoUrl: string;
  chartName: string;
  chartVersion: string;
  valuesYaml?: string;
  valuesOverrides?: Record<string, string>;
}

export interface RawManifestEntry {
  name: string;
  yaml: string;
  order: number;
}

export interface RawManifestSourceConfig {
  type: 'raw_manifest';
  manifests: RawManifestEntry[];
  templateEngine?: 'handlebars' | 'none';
  templateVariables?: Record<string, string>;
}

export type ApplicationSourceConfig =
  | DockerImageSourceConfig
  | GitBuildSourceConfig
  | HelmChartSourceConfig
  | RawManifestSourceConfig;

export interface ApplicationEnvVar {
  name: string;
  value: string;
  secret?: boolean;
  /**
   * Provenance, used by a manifest (flui.yaml) deploy to decide ownership: the
   * deploy is authoritative ONLY over `manifest` keys. `user` (set via `--env` or
   * the dashboard) and `link` (catalog building-block refs) survive subsequent
   * deploys and are never clobbered. Legacy entries have no source.
   */
  source?: 'manifest' | 'user' | 'link';
  /**
   * When set, the env var is rendered as a Kubernetes `secretKeyRef` pointing
   * to an externally-managed Secret (e.g. the K8s Secret owned by a catalog
   * building block like postgresql). The `value` field is ignored and no
   * value is stored in Flui's DB — the pod reads the secret directly from
   * the referenced K8s Secret at start time, so credentials never leave the
   * cluster.
   */
  externalSecretRef?: {
    secretName: string;
    key: string;
  };
  /**
   * The key is declared but its value has not been delivered yet: a sensitive
   * variable an agent asked for and a person still has to supply.
   *
   * This is a STATE, not an error. `value` is empty and stays empty until a
   * human delivers it out of band (`flui app env set`, or the browser form).
   * Nothing renders a pending var into the cluster — no Secret entry and no
   * `secretKeyRef` — because an empty credential the container accepts is worse
   * than a missing one it refuses: `POSTGRES_PASSWORD=""` is an open door,
   * while an absent variable fails loudly at boot.
   */
  pending?: boolean;
  /**
   * This value was produced by `valueFrom.generate` rather than read from the
   * manifest. A `manifest`-sourced key is normally reclaimed (and so re-read)
   * from the manifest on every deploy — but a generated value has nothing to
   * re-read, only a random draw that must stay put once made, or a redeploy
   * would rotate a running app's own JWT secret or DB password. `manifestEnvVar`
   * checks this flag to reuse the stored value instead of drawing a new one.
   */
  generated?: boolean;
  /**
   * Inside a temporary instance only: the `valueFrom.service` this value came
   * from. It is worked out again at each release, because the component it
   * names may have been made, or have changed port, in the meantime.
   */
  serviceRef?: { service: string; key: 'url' | 'host' | 'port' };
}

export interface ApplicationResources {
  cpu?: { request?: string; limit?: string };
  memory?: { request?: string; limit?: string };
  /**
   * Bytes outside a volume: the writable layer, the logs, any emptyDir. The one
   * byte ceiling the kubelet enforces — a container past its limit is evicted.
   */
  ephemeralStorage?: { request?: string; limit?: string };
}

/** Pod/container security; only set fields are emitted. Mainly `fsGroup` so non-root images can write a PVC. */
export interface ApplicationSecurityContext {
  fsGroup?: number;
  runAsUser?: number;
  runAsGroup?: number;
  runAsNonRoot?: boolean;
  hardened?: boolean;
  /**
   * Set by the platform, never stored, for a workload on the guests' cluster:
   * the runtime's default syscall filter, no privilege escalation, no raw
   * sockets and no service-account token, while still letting an ordinary
   * image start as root.
   */
  guestBaseline?: boolean;
  /** Set by the platform, never stored, for a workload of a temporary instance. */
  instance?: InstanceRuntime;
}

export interface ApplicationScaling {
  enabled: boolean;
  minReplicas?: number;
  maxReplicas?: number;
  targetCPU?: number;
  targetMemory?: number;
  horizontal?: ApplicationHorizontalScaling;
  vertical?: ApplicationVerticalScaling;
  /** Scale on a NATS queue instead of CPU and memory, down to no replica while it is empty. */
  queue?: ApplicationQueueScaling;
}

export interface ApplicationQueueScaling {
  /** Public key of the application's NATS account. */
  account: string;
  stream: string;
  consumer: string;
  /** Messages waiting per replica before another one is added. */
  lagThreshold: number;
  min: number;
  max: number;
}

export interface ApplicationHorizontalScaling {
  enabled: boolean;
  min?: number;
  max?: number;
  metrics?: ApplicationHpaMetric[];
  behavior?: ApplicationHpaBehavior;
}

export interface ApplicationHpaMetric {
  type: 'cpu' | 'memory';
  utilization: number;
}

export interface ApplicationHpaBehavior {
  scaleUp?: ApplicationHpaBehaviorPolicy;
  scaleDown?: ApplicationHpaBehaviorPolicy;
}

export interface ApplicationHpaBehaviorPolicy {
  stabilizationWindowSeconds: number;
  step: number;
}

export interface ApplicationVerticalScaling {
  enabled: boolean;
  mode: 'Off' | 'Initial' | 'Recreate' | 'Auto';
  bounds?: {
    cpu?: { min: string; max: string };
    memory?: { min: string; max: string };
  };
  updatePolicy?: {
    trigger?: Array<'OOMKilled' | 'CPUThrottling'>;
    cooldownSeconds?: number;
  };
}

export interface ApplicationVolume {
  name: string;
  mountPath: string;
  size?: string;
  storageClass?: string;
  claimNameOverride?: string;
}

export interface ApplicationHealthProbe {
  type: 'http' | 'tcp' | 'exec' | 'none';
  httpPath?: string;
  httpPort?: number;
  httpScheme?: 'HTTP' | 'HTTPS';
  httpHeaders?: Record<string, string>;
  tcpPort?: number;
  execCommand?: string[];
  initialDelaySeconds?: number;
  periodSeconds?: number;
  timeoutSeconds?: number;
  failureThreshold?: number;
}
