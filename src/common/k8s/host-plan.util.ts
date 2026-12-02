import { HOST_TOOLS_IMAGE } from '../../config/platform-images.config';
import {
  SUC_NAMESPACE,
  SUC_SERVICE_ACCOUNT,
} from '../../modules/platform-updates/utils/k3s-plans.util';

/**
 * Pieces of a system-upgrade-controller Plan that runs a script on every node's
 * host, shared by everything Flui keeps in step on the nodes this way.
 */
export type HostPlanDoc = Record<string, unknown>;

export const PLATFORM_PROVENANCE = {
  'app.kubernetes.io/managed-by': 'flui-cloud',
  'flui.cloud/managed': 'true',
  'flui.cloud/scope': 'system',
  'flui.cloud/owner-kind': 'platform',
  'flui.cloud/owner-id': 'flui-core',
};

export const ALL_TAINTS = [{ operator: 'Exists' }];

export const LINUX_NODES = {
  matchExpressions: [
    { key: 'kubernetes.io/os', operator: 'In', values: ['linux'] },
  ],
};

export function hostPlanSecret(
  name: string,
  files: Record<string, string>,
): HostPlanDoc {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name, namespace: SUC_NAMESPACE, labels: PLATFORM_PROVENANCE },
    type: 'Opaque',
    stringData: files,
  };
}

export function hostPlan(
  name: string,
  labels: Record<string, string>,
  spec: HostPlanDoc,
): HostPlanDoc {
  return {
    apiVersion: 'upgrade.cattle.io/v1',
    kind: 'Plan',
    metadata: {
      name,
      namespace: SUC_NAMESPACE,
      labels: { ...PLATFORM_PROVENANCE, ...labels },
    },
    spec: { serviceAccountName: SUC_SERVICE_ACCOUNT, ...spec },
  };
}

/** Runs a script from the Plan's secret in the host's root, as root. */
export function hostRun(secretName: string, file: string): HostPlanDoc {
  return {
    image: HOST_TOOLS_IMAGE,
    command: ['chroot', '/host'],
    args: ['sh', `/run/system-upgrade/secrets/${secretName}/${file}`],
  };
}

export const hostSecretMount = (name: string) => [
  { name, path: `/host/run/system-upgrade/secrets/${name}` },
];
