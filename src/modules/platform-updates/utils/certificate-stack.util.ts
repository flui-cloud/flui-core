import { HOST_TOOLS_IMAGE } from '../../../config/platform-images.config';
import { bareRepository, splitImageRef } from './declared-image.util';
import { scriptPinnedImages } from './script-pins.util';

export const CERTIFICATE_NAMESPACE = 'cert-manager';
const MANAGED = { 'flui.cloud/managed-by': 'flui-cloud' };
export const CERTIFICATE_MODULE = 'modules/cert-manager.sh';
export const VERIFIED_DOWNLOAD_MODULE = 'modules/verified-download.sh';
export const STACK_EXIT_MARKER = 'FLUI_CERTIFICATE_STACK_EXIT';
export const STACK_JOB_DEADLINE_SECONDS = 2700;

export interface StackComponent {
  deployment: string;
  name: string;
  repository: string;
  /** Only on some clusters: kept up to date there, never added to the others. */
  optional?: boolean;
}

/** What the bootstrap's cert-manager module installs, by the Deployment that runs each part. */
export const CERTIFICATE_STACK: StackComponent[] = [
  {
    deployment: CERTIFICATE_NAMESPACE,
    name: CERTIFICATE_NAMESPACE,
    repository: 'quay.io/jetstack/cert-manager-controller',
  },
  {
    deployment: 'cert-manager-cainjector',
    name: 'cert-manager CA injector',
    repository: 'quay.io/jetstack/cert-manager-cainjector',
  },
  {
    deployment: 'cert-manager-webhook',
    name: 'cert-manager webhook',
    repository: 'quay.io/jetstack/cert-manager-webhook',
  },
  {
    deployment: 'cert-manager-webhook-hetzner',
    name: 'Hetzner DNS webhook',
    repository: 'docker.io/hetzner/cert-manager-webhook-hetzner',
  },
  {
    deployment: 'scaleway-certmanager-webhook',
    name: 'Scaleway DNS webhook',
    repository: 'docker.io/scaleway/cert-manager-webhook-scaleway',
  },
  {
    deployment: 'flui-certificate-webhook',
    name: 'Flui DNS webhook',
    repository: 'ghcr.io/flui-cloud/certificate-webhook',
    optional: true,
  },
];

export interface RunningPart {
  image: string | null;
  available: boolean;
}

export interface StackChange {
  deployment: string;
  name: string;
  from: string | null;
  to: string;
}

export interface CertificateStackPlan {
  /** False when the release's bootstrap has no cert-manager module to run. */
  supported: boolean;
  changes: StackChange[];
}

interface ImageParts {
  repository: string;
  tag: string;
  digest: string | null;
}

function imageParts(ref: string): ImageParts | null {
  const split = splitImageRef(ref);
  if (!split) return null;
  const at = ref.indexOf('@');
  return {
    repository: bareRepository(split.repository),
    tag: split.tag,
    digest: at >= 0 ? ref.slice(at + 1) : null,
  };
}

function versionOf(tag: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return m ? m.slice(1).map(Number) : null;
}

function isNewer(tag: string, than: string): boolean {
  const a = versionOf(tag);
  const b = versionOf(than);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

/** The image each part should run, from the digests the module pins. */
export function stackTargets(moduleText: string): Map<string, string> {
  const pins = scriptPinnedImages(moduleText);
  const out = new Map<string, string>();
  for (const part of CERTIFICATE_STACK) {
    const repository = bareRepository(part.repository);
    const pin = pins.find((p) => imageParts(p)?.repository === repository);
    if (pin) out.set(part.deployment, pin);
  }
  return out;
}

function leftOut(
  part: StackComponent,
  running: Map<string, RunningPart | null>,
): boolean {
  return !!part.optional && !running.get(part.deployment);
}

/**
 * The parts a cluster has to move: missing, on another tag, or not on the
 * target's digest. A part already newer than the target is left alone, since
 * the module never downgrades.
 */
export function stackChanges(
  running: Map<string, RunningPart | null>,
  targets: Map<string, string>,
): StackChange[] {
  const out: StackChange[] = [];
  for (const part of CERTIFICATE_STACK) {
    const to = targets.get(part.deployment);
    if (!to || leftOut(part, running)) continue;
    const from = running.get(part.deployment)?.image ?? null;
    const want = imageParts(to);
    const have = from ? imageParts(from) : null;
    const same =
      !!want &&
      !!have &&
      have.repository === want.repository &&
      have.tag === want.tag &&
      (!want.digest || have.digest === want.digest);
    const ahead =
      !!want &&
      !!have &&
      have.repository === want.repository &&
      isNewer(have.tag, want.tag);
    if (!same && !ahead) {
      out.push({ deployment: part.deployment, name: part.name, from, to });
    }
  }
  return out;
}

/** Parts that run the target but are not available. */
export function unavailableParts(
  running: Map<string, RunningPart | null>,
  targets: Map<string, string>,
): string[] {
  return CERTIFICATE_STACK.filter(
    (p) =>
      targets.has(p.deployment) &&
      !leftOut(p, running) &&
      !running.get(p.deployment)?.available,
  ).map((p) => p.name);
}

export function describeChange(change: StackChange): string {
  const to = imageParts(change.to)?.tag ?? change.to;
  if (!change.from) return `${change.name}: installs ${to}`;
  const from = imageParts(change.from)?.tag ?? change.from;
  return from === to
    ? `${change.name} ${to}: pinned by digest`
    : `${change.name} ${from} → ${to}`;
}

/** The exit status the module reported, or null when it never got that far. */
export function stackExitCode(logs: string): number | null {
  const lines = logs
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith(`${STACK_EXIT_MARKER} `));
  const last = lines.at(-1);
  if (!last) return null;
  const code = Number(last.slice(STACK_EXIT_MARKER.length + 1));
  return Number.isInteger(code) ? code : null;
}

/** The last lines of a log that say what went wrong, for an error message. */
export function logTail(logs: string, count = 6): string {
  return logs
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(STACK_EXIT_MARKER))
    .slice(-count)
    .join(' · ');
}

/** What runs after the two modules are read, on the master itself. */
export function stackRunScript(): string {
  return [
    'export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'export HOME=/root',
    'export KUBECONFIG=/etc/rancher/k3s/k3s.yaml',
    'cd /tmp',
    'install_certificate_stack',
    `echo "${STACK_EXIT_MARKER} $?"`,
    '',
  ].join('\n');
}

/** The modules and the closing lines the job runs, in the order they are read. */
export function stackPayload(
  verifiedDownload: string,
  certManager: string,
): Record<string, string> {
  return {
    '1-verified-download.sh': verifiedDownload,
    '2-cert-manager.sh': certManager,
    '3-run.sh': stackRunScript(),
  };
}

export function stackPayloadManifest(
  name: string,
  namespace: string,
  payload: Record<string, string>,
): string {
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name,
      namespace,
      labels: MANAGED,
    },
    data: payload,
  });
}

/**
 * A privileged job on the master that runs the release's cert-manager module
 * in the host's mount and network namespaces, with the host's own kubectl, Helm
 * and K3s kubeconfig: the same code, tools and credentials a new master uses
 * while it is built. The script travels as an argument rather than on stdin,
 * so nothing the module runs can read the rest of it.
 */
export function stackJobManifest(
  name: string,
  namespace: string,
  node: string,
): string {
  const script = [
    'apk add --no-cache util-linux >/dev/null 2>&1 || true',
    'SCRIPT=$(cat /payload/1-verified-download.sh /payload/2-cert-manager.sh /payload/3-run.sh)',
    'exec nsenter -t 1 -m -n -- /bin/bash -c "$SCRIPT"',
  ].join('\n');
  return JSON.stringify({
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name,
      namespace,
      labels: {
        ...MANAGED,
        'flui-resource-type': 'certificate-stack',
      },
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: STACK_JOB_DEADLINE_SECONDS,
      ttlSecondsAfterFinished: 3600,
      template: {
        metadata: {
          labels: {
            ...MANAGED,
            'flui-certificate-stack-job': name,
          },
        },
        spec: {
          restartPolicy: 'Never',
          hostPID: true,
          nodeSelector: { 'kubernetes.io/hostname': node },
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
              name: 'certificates',
              image: HOST_TOOLS_IMAGE,
              securityContext: { privileged: true },
              command: ['sh', '-c', script],
              volumeMounts: [
                { name: 'payload', mountPath: '/payload', readOnly: true },
              ],
            },
          ],
          volumes: [{ name: 'payload', configMap: { name } }],
        },
      },
    },
  });
}
