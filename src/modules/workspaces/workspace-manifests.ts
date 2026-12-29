import { dump } from 'js-yaml';
import { WORKSPACE_LABEL } from '../infrastructure/egress/egress-policy.core';
import { podSecurityLabels } from '../sandbox/sandbox.config';

export const WORKSPACE_APP = 'workspace';
export const WORKSPACE_PRIORITY_CLASS = 'flui-workspace';
export const WORKSPACE_SELECTOR = `app=${WORKSPACE_APP}`;
/** On the pods that read or write the files for a backup: Flui's own program, never the person's. */
export const COPY_LABEL = 'flui.cloud/workspace-backup';
export const FILES_CLAIM = 'files';
export const HOME_CLAIM = 'home';

/** Shared by nothing else on a server, so its processes and files are its own there too. */
export const FIRST_UID = 200_000;
export const LAST_UID = 999_999;

export const WORKSPACE_SIZES = {
  small: { label: 'Small', cpu: 1000, memoryMi: 1280 },
  medium: { label: 'Medium', cpu: 2000, memoryMi: 3072 },
  large: { label: 'Large', cpu: 4000, memoryMi: 6144 },
} as const;

export type WorkspaceSize = keyof typeof WORKSPACE_SIZES;

export const RESERVED_CPU = 50;
/**
 * Next to nothing, on purpose. A server short of memory first gives up what
 * uses more than it reserved, and only among those looks at the priority: a
 * Workspace still inside a larger reserve outlived the programs that reserve
 * none, and those were put out in its place.
 */
const RESERVED_MI = 1;

export interface WorkspaceSpec {
  id: string;
  namespace: string;
  uid: number;
  size: WorkspaceSize;
  filesGb: number;
  homeGb: number;
  storageClass?: string | null;
  image: string;
  /** Changing it replaces the running machine, so it holds what only a start may change. */
  generation: number;
}

const MANAGED = {
  'app.kubernetes.io/managed-by': 'flui',
};

const labelsOf = (id: string) => ({ ...MANAGED, [WORKSPACE_LABEL]: id });

const yaml = (doc: Record<string, unknown>) =>
  dump(doc, { lineWidth: -1, noRefs: true });

/**
 * Under pressure the server gives up a Workspace before any application, and a
 * Workspace never pushes anything out to make room for itself.
 */
export const WORKSPACE_PRIORITY_MANIFEST = yaml({
  apiVersion: 'scheduling.k8s.io/v1',
  kind: 'PriorityClass',
  metadata: { name: WORKSPACE_PRIORITY_CLASS, labels: MANAGED },
  value: -100,
  preemptionPolicy: 'Never',
  globalDefault: false,
  description: 'Personal Workspaces: evicted before applications.',
});

export function workspaceNamespace(id: string): string {
  return `flui-ws-${id.replaceAll('-', '').slice(0, 20)}`;
}

/** What has to exist before anything runs, in the order it is applied. */
export function buildWorkspaceBase(spec: WorkspaceSpec): string[] {
  const { id, namespace } = spec;
  const labels = labelsOf(id);
  const size = WORKSPACE_SIZES[spec.size];
  const claim = (name: string, gb: number) =>
    yaml({
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: { name, namespace, labels },
      spec: {
        accessModes: ['ReadWriteOnce'],
        ...(spec.storageClass ? { storageClassName: spec.storageClass } : {}),
        resources: { requests: { storage: `${gb}Gi` } },
      },
    });
  return [
    WORKSPACE_PRIORITY_MANIFEST,
    yaml({
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: {
        name: namespace,
        labels: { ...labels, ...podSecurityLabels('restricted') },
      },
    }),
    // Room for the Workspace and one copy of its files at a time, nothing more.
    yaml({
      apiVersion: 'v1',
      kind: 'ResourceQuota',
      metadata: { name: 'workspace', namespace, labels },
      spec: {
        hard: {
          pods: '3',
          'requests.memory': `${RESERVED_MI + 1024}Mi`,
          'limits.memory': `${size.memoryMi + 2048}Mi`,
          'limits.cpu': `${size.cpu + 2000}m`,
          persistentvolumeclaims: '4',
          services: '0',
          'services.nodeports': '0',
          'services.loadbalancers': '0',
        },
      },
    }),
    yaml({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: { name: 'workspace-isolation', namespace, labels },
      spec: {
        podSelector: {},
        policyTypes: ['Ingress', 'Egress'],
        ingress: [],
        egress: [
          {
            to: [
              {
                namespaceSelector: {
                  matchLabels: {
                    'kubernetes.io/metadata.name': 'kube-system',
                  },
                },
                podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
              },
            ],
            ports: [
              { protocol: 'UDP', port: 53 },
              { protocol: 'TCP', port: 53 },
            ],
          },
        ],
      },
    }),
    // The storage for backups may be on a private address.
    yaml({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: { name: 'workspace-backup', namespace, labels },
      spec: {
        podSelector: { matchLabels: { [COPY_LABEL]: 'true' } },
        policyTypes: ['Egress'],
        egress: [{}],
      },
    }),
    yaml({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: 'workspace-user', namespace, labels },
      data: {
        passwd: `root:x:0:0:root:/root:/usr/sbin/nologin\ndev:x:${spec.uid}:${spec.uid}:dev:/home/dev:/bin/bash\n`,
        group: `root:x:0:\ndev:x:${spec.uid}:\n`,
      },
    }),
    claim(FILES_CLAIM, spec.filesGb),
    claim(HOME_CLAIM, spec.homeGb),
  ];
}

/**
 * Flui's own address and the public ones of the servers, where applications
 * answer, reached on the web port like anybody on the internet reaches them.
 * They have to be named because they belong to servers a Workspace may not reach.
 */
export function buildFluiDoor(
  id: string,
  namespace: string,
  addresses: string[],
): string {
  return yaml({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: 'workspace-flui', namespace, labels: labelsOf(id) },
    spec: {
      podSelector: {},
      policyTypes: ['Egress'],
      egress: addresses.length
        ? [
            {
              to: addresses.map((address) => ({
                ipBlock: { cidr: `${address}/32` },
              })),
              ports: [{ protocol: 'TCP', port: 443 }],
            },
          ]
        : [],
    },
  });
}

const CONFINED = {
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  capabilities: { drop: ['ALL'] },
};

const onlyOn = (servers: string[]) => ({
  nodeAffinity: {
    requiredDuringSchedulingIgnoredDuringExecution: {
      nodeSelectorTerms: servers.map((name) => ({
        matchFields: [{ key: 'metadata.name', operator: 'In', values: [name] }],
      })),
    },
  },
});

export function buildWorkspaceMachine(
  spec: WorkspaceSpec,
  replicas: 0 | 1,
  /** The servers it may be placed on. None named means its files decide. */
  servers: string[] = [],
): string {
  const { id, namespace, uid } = spec;
  const size = WORKSPACE_SIZES[spec.size];
  const labels = { ...labelsOf(id), app: WORKSPACE_APP };
  return yaml({
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: WORKSPACE_APP, namespace, labels },
    spec: {
      replicas,
      revisionHistoryLimit: 1,
      // Two machines on the same files would each believe they are the only one.
      strategy: { type: 'Recreate' },
      selector: { matchLabels: { app: WORKSPACE_APP } },
      template: {
        metadata: {
          labels,
          annotations: { 'flui.cloud/generation': String(spec.generation) },
        },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          hostname: 'workspace',
          terminationGracePeriodSeconds: 15,
          priorityClassName: WORKSPACE_PRIORITY_CLASS,
          ...(servers.length ? { affinity: onlyOn(servers) } : {}),
          securityContext: {
            runAsNonRoot: true,
            runAsUser: uid,
            runAsGroup: uid,
            fsGroup: uid,
            fsGroupChangePolicy: 'OnRootMismatch',
            seccompProfile: { type: 'RuntimeDefault' },
          },
          // A volume is writable by everybody and has no sticky bit, which some
          // programs refuse to trust: /tmp is a folder of its own inside it.
          initContainers: [
            {
              name: 'tmp',
              image: spec.image,
              imagePullPolicy: 'IfNotPresent',
              command: [
                '/bin/sh',
                '-c',
                'mkdir -p /scratch/tmp && chmod 1777 /scratch/tmp',
              ],
              resources: {
                requests: { cpu: `${RESERVED_CPU}m`, memory: '1Mi' },
                limits: { cpu: '100m', memory: '64Mi' },
              },
              securityContext: CONFINED,
              volumeMounts: [{ name: 'tmp', mountPath: '/scratch' }],
            },
          ],
          containers: [
            {
              name: WORKSPACE_APP,
              image: spec.image,
              imagePullPolicy: 'IfNotPresent',
              readinessProbe: {
                // eslint-disable-next-line sonarjs/publicly-writable-directories -- the Workspace's own /tmp
                exec: { command: ['test', '-e', '/tmp/workspace-ready'] },
                periodSeconds: 2,
                failureThreshold: 60,
              },
              resources: {
                requests: {
                  cpu: `${RESERVED_CPU}m`,
                  memory: `${RESERVED_MI}Mi`,
                  'ephemeral-storage': '256Mi',
                },
                limits: {
                  cpu: `${size.cpu}m`,
                  memory: `${size.memoryMi}Mi`,
                  'ephemeral-storage': '4Gi',
                },
              },
              securityContext: CONFINED,
              volumeMounts: [
                { name: 'files', mountPath: '/work' },
                { name: 'home', mountPath: '/home/dev' },
                { name: 'cache', mountPath: '/home/dev/.cache' },
                { name: 'tmp', mountPath: '/tmp', subPath: 'tmp' },
                {
                  name: 'user',
                  mountPath: '/etc/passwd',
                  subPath: 'passwd',
                  readOnly: true,
                },
                {
                  name: 'user',
                  mountPath: '/etc/group',
                  subPath: 'group',
                  readOnly: true,
                },
              ],
            },
          ],
          volumes: [
            {
              name: 'files',
              persistentVolumeClaim: { claimName: FILES_CLAIM },
            },
            { name: 'home', persistentVolumeClaim: { claimName: HOME_CLAIM } },
            { name: 'cache', emptyDir: { sizeLimit: '2Gi' } },
            { name: 'tmp', emptyDir: { sizeLimit: '1Gi' } },
            { name: 'user', configMap: { name: 'workspace-user' } },
          ],
        },
      },
    },
  });
}
