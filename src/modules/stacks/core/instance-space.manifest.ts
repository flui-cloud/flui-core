import { randomBytes } from 'node:crypto';
import {
  CLONE_DATA_LABEL,
  DATA_JOB_LABEL,
  allBut,
} from '../../infrastructure/egress/egress-policy.core';
import { POOLER_OF_LABEL } from '../../applications/utils/db-pooler.core';
import { proxySourceCidrs } from '../../infrastructure/egress/proxy-sources';
import {
  WORKLOAD_EPHEMERAL_DEFAULT,
  WORKLOAD_EPHEMERAL_REQUEST,
} from '../../applications/utils/workload-ephemeral';
import { buildSpaceLimits } from '../../infrastructure/shared/utils/space-limits.manifest';
import {
  INSTANCE_LIMIT_RANGE_NAME,
  INSTANCE_QUOTA_MARGIN,
  INSTANCE_QUOTA_NAME,
} from '../../shared/utils/quota-refusal.util';
import type { InstanceCeiling } from './instance-limits.core';

export const INSTANCE_FENCE_NAME = 'flui-instance';
const INSTANCE_CERTIFICATES_NAME = 'flui-instance-certificates';
export const INSTANCE_SHARED_NAME = 'flui-instance-shared';
const PUBLISHED_PREFIX = 'flui-published-';

/** What answers a certificate authority that asks for proof over HTTP. */
const HTTP_PROOF_LABEL = 'acme.cert-manager.io/http01-solver';
const HTTP_PROOF_PORT = 8089;

/** Room for a stack and its jobs; what an instance may really use is CPU, memory and storage. */
const MOST_OBJECTS = '100';

/** What a shared dependency listens on, read from its own service. */
export interface SharedTarget {
  namespace: string;
  podLabels: Record<string, string>;
  ports: Array<{ port: number | string; protocol: string }>;
}

type Peer = Record<string, unknown>;

const policy = (
  namespace: string,
  name: string,
  spec: Record<string, unknown>,
) =>
  JSON.stringify({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name,
      namespace,
      labels: { 'app.kubernetes.io/managed-by': 'flui' },
    },
    spec,
  });

const proxies = (): Peer[] =>
  proxySourceCidrs().map((cidr) => ({ ipBlock: { cidr } }));

const nameResolution = {
  to: [
    {
      namespaceSelector: {
        matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' },
      },
      podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
    },
  ],
  ports: [
    { protocol: 'UDP', port: 53 },
    { protocol: 'TCP', port: 53 },
  ],
};

/**
 * Nothing in and nothing out, but between the instance's own pods and to name
 * resolution. What is published, the internet and the dependencies the stack
 * shares are opened by policies of their own: they add up, and each can be
 * taken away alone. This one alone holds for the jobs on its data, whose
 * commands may read the address of something real in their variables.
 */
export function buildInstanceFence(namespace: string): string {
  return [
    policy(namespace, INSTANCE_FENCE_NAME, {
      podSelector: {},
      policyTypes: ['Ingress', 'Egress'],
      ingress: [{ from: [{ podSelector: {} }] }],
      egress: [nameResolution, { to: [{ podSelector: {} }] }],
    }),
    policy(namespace, INSTANCE_CERTIFICATES_NAME, {
      podSelector: { matchLabels: { [HTTP_PROOF_LABEL]: 'true' } },
      policyTypes: ['Ingress'],
      ingress: [
        {
          from: proxies(),
          ports: [{ protocol: 'TCP', port: HTTP_PROOF_PORT }],
        },
      ],
    }),
  ].join('\n---\n');
}

export function publishedPolicyName(endpointId: string): string {
  return `${PUBLISHED_PREFIX}${endpointId}`;
}

/** Lets the platform's proxy, and nothing else, reach one published port. */
export function buildPublishedPort(
  namespace: string,
  endpointId: string,
  podLabels: Record<string, string>,
  port: number,
): string {
  return policy(namespace, publishedPolicyName(endpointId), {
    podSelector: { matchLabels: podLabels },
    policyTypes: ['Ingress'],
    ingress: [{ from: proxies(), ports: [{ protocol: 'TCP', port }] }],
  });
}

export const copyWayInName = (run: string): string => `flui-copy-${run}`;

export const cloneFenceNames = (stackId: string) => ({
  data: `flui-copied-data-${stackId}`,
  poolers: `flui-copy-poolers-${stackId}`,
  steps: `flui-copy-steps-${stackId}`,
});

const among = (key: string, values: string[]) => ({
  key,
  operator: 'In',
  values,
});

/**
 * In the space of a project, while the data of a permanent copy is not ready:
 * its databases reach each other and the jobs that prepare the data reach
 * them, and nothing else does. No code of the copy, were it to run after all,
 * nor what a schedule of a database runs. Those jobs reach nothing else either.
 */
export function buildCloneFence(
  namespace: string,
  stackId: string,
  { all, stores }: { all: string[]; stores: string[] },
): string {
  const names = cloneFenceNames(stackId);
  const parts = {
    podSelector: { matchExpressions: [among('flui-app-id', all)] },
  };
  // Its pods carry the id of the database under a label of their own.
  const poolers = {
    podSelector: { matchExpressions: [among(POOLER_OF_LABEL, stores)] },
  };
  const steps = {
    podSelector: { matchLabels: { [CLONE_DATA_LABEL]: stackId } },
  };
  const into = {
    policyTypes: ['Ingress'],
    ingress: [
      {
        from: [
          {
            podSelector: {
              matchExpressions: [
                among('flui-app-id', stores),
                { key: 'flui.cloud/resource', operator: 'DoesNotExist' },
              ],
            },
          },
          poolers,
          steps,
        ],
      },
    ],
  };
  return [
    policy(namespace, names.data, { ...parts, ...into }),
    policy(namespace, names.poolers, { ...poolers, ...into }),
    policy(namespace, names.steps, {
      ...steps,
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [nameResolution, { to: [parts, poolers] }],
    }),
  ].join('\n---\n');
}

/** Lets one job, next to the original, fill one database of the instance. */
export const buildCopyWayIn = (
  namespace: string,
  to: {
    run: string;
    from: string;
    podLabels: Record<string, string>;
    port: number;
  },
): string =>
  policy(namespace, copyWayInName(to.run), {
    podSelector: { matchLabels: to.podLabels },
    policyTypes: ['Ingress'],
    ingress: [
      {
        from: [
          {
            namespaceSelector: {
              matchLabels: { 'kubernetes.io/metadata.name': to.from },
            },
            podSelector: { matchLabels: { [DATA_JOB_LABEL]: to.run } },
          },
        ],
        ports: [{ protocol: 'TCP', port: to.port }],
      },
    ],
  });

const COPY_SPACE = /^flui-copy-[0-9a-f]{10}$/;

/** A space for one load and nothing else, whose name no project can have. */
export const newCopySpace = (): string =>
  `flui-copy-${randomBytes(5).toString('hex')}`;

export const isCopySpace = (namespace: string): boolean =>
  COPY_SPACE.test(namespace);

/**
 * All that a load on another cluster than the original's may reach: names, the
 * one database it fills, and the storage of the backup. Nothing gets in. It is
 * a rule of that space, so the database and the copy never get this way out.
 */
export const buildCopySpaceFence = (
  namespace: string,
  to: { namespace: string; podLabels: Record<string, string>; port: number },
  archive: { port: number; except?: string[]; only?: string[] },
): string =>
  policy(namespace, 'flui-copy', {
    podSelector: {},
    policyTypes: ['Ingress', 'Egress'],
    ingress: [],
    egress: [
      nameResolution,
      {
        to: [
          {
            namespaceSelector: {
              matchLabels: { 'kubernetes.io/metadata.name': to.namespace },
            },
            podSelector: { matchLabels: to.podLabels },
          },
        ],
        ports: [{ protocol: 'TCP', port: to.port }],
      },
      {
        to: archive.only
          ? archive.only.map((cidr) => ({ ipBlock: { cidr } }))
          : [{ ipBlock: { cidr: '0.0.0.0/0', except: archive.except } }],
        ports: [{ protocol: 'TCP', port: archive.port }],
      },
    ],
  });

/** The dependencies the stack shares, each on its own ports and nothing beside them. */
export function buildSharedDependencies(
  namespace: string,
  targets: SharedTarget[],
): string {
  return policy(namespace, INSTANCE_SHARED_NAME, {
    podSelector: allBut(DATA_JOB_LABEL),
    policyTypes: ['Egress'],
    egress: targets.map((target) => ({
      to: [
        {
          namespaceSelector: {
            matchLabels: { 'kubernetes.io/metadata.name': target.namespace },
          },
          podSelector: { matchLabels: target.podLabels },
        },
      ],
      ports: target.ports,
    })),
  });
}

/** For a policy written before the jobs on data were left out of it. */
export const leavesOutDataJobs = (sharedPolicy: {
  spec?: { podSelector?: { matchExpressions?: Array<{ key?: string }> } };
}): boolean =>
  !!sharedPolicy.spec?.podSelector?.matchExpressions?.some(
    (e) => e.key === DATA_JOB_LABEL,
  );

export const dataJobsLeftOut = (namespace: string) => ({
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: { name: INSTANCE_SHARED_NAME, namespace },
  spec: { podSelector: allBut(DATA_JOB_LABEL) },
});

/**
 * What holds an instance to its ceiling on the cluster itself. A quota on
 * limits refuses a container without one, so those are given the ones Flui
 * renders by default. CPU and memory are a little above the ceiling, for what
 * Flui starts there itself. Storage counts the sizes declared: the bytes
 * written are another matter.
 */
export function buildInstanceLimits(
  namespace: string,
  ceiling: InstanceCeiling,
): string {
  const cpu = `${ceiling.cpuMillicores + INSTANCE_QUOTA_MARGIN.cpuMillicores}m`;
  const memory = `${ceiling.memoryMi + INSTANCE_QUOTA_MARGIN.memoryMi}Mi`;
  const storage = `${ceiling.storageMi}Mi`;
  return buildSpaceLimits(namespace, {
    quotaName: INSTANCE_QUOTA_NAME,
    limitRangeName: INSTANCE_LIMIT_RANGE_NAME,
    labels: { 'flui.cloud/managed-by': 'flui-cloud' },
    hard: {
      'limits.cpu': cpu,
      'limits.memory': memory,
      'requests.storage': storage,
      pods: MOST_OBJECTS,
      services: MOST_OBJECTS,
      persistentvolumeclaims: MOST_OBJECTS,
    },
    container: {
      default: {
        cpu: '500m',
        memory: '256Mi',
        'ephemeral-storage': WORKLOAD_EPHEMERAL_DEFAULT,
      },
      defaultRequest: {
        cpu: '100m',
        memory: '128Mi',
        'ephemeral-storage': WORKLOAD_EPHEMERAL_REQUEST,
      },
    },
    volumeMax: storage,
  });
}

/** Read by every pod that does not say otherwise, whoever writes it. */
export function buildTokenlessAccount(namespace: string): string {
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'ServiceAccount',
    metadata: { name: 'default', namespace },
    automountServiceAccountToken: false,
  });
}
