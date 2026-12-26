'use strict';
const { send } = require('./http');
const { APPS, NAMESPACE, PROJECT } = require('./world');
const {
  DISK_USED,
  KEPT_MB,
  iso,
  machines,
  placement,
  podName,
} = require('./fleet');

function labels(app) {
  return {
    app: app.slug,
    'app.kubernetes.io/name': app.slug,
    'flui-app-id': app.id,
    'flui.cloud/app-id': app.id,
    ...(app.project ? { 'flui.cloud/project': PROJECT } : {}),
  };
}

function podOf(state, { app, index, server, ip }, now) {
  const loadChange = state.data.load.at(-1)?.at ?? now;
  const since = index < app.copies ? now - 9 * 86_400_000 : loadChange;
  const running = server !== null;
  const requests = { cpu: `${app.cpuM}m`, memory: `${app.memMb}Mi` };
  return {
    metadata: {
      name: podName(app, index),
      uid: `${app.id}-${index}`,
      namespace: NAMESPACE,
      labels: labels(app),
      creationTimestamp: iso(since),
      ownerReferences: [
        {
          apiVersion: 'apps/v1',
          kind: app.workload === 'statefulset' ? 'StatefulSet' : 'ReplicaSet',
          name: app.slug,
          uid: app.id,
          controller: true,
        },
      ],
    },
    spec: {
      nodeName: server ?? undefined,
      containers: [
        {
          name: app.slug,
          image: `demo/${app.slug}:1.0.0`,
          resources: { requests, limits: { memory: `${app.limitMb}Mi` } },
          ports: [{ containerPort: app.port }],
        },
      ],
    },
    status: running
      ? {
          phase: 'Running',
          podIP: ip,
          startTime: iso(since),
          conditions: [
            'PodScheduled',
            'Initialized',
            'ContainersReady',
            'Ready',
          ].map((type) => ({
            type,
            status: 'True',
            lastTransitionTime: iso(since),
          })),
          containerStatuses: [
            {
              name: app.slug,
              ready: true,
              started: true,
              restartCount: 0,
              image: `demo/${app.slug}:1.0.0`,
              imageID: '',
              state: { running: { startedAt: iso(since) } },
              lastState: {},
            },
          ],
        }
      : {
          phase: 'Pending',
          conditions: [
            {
              type: 'PodScheduled',
              status: 'False',
              reason: 'Unschedulable',
              lastTransitionTime: iso(since),
              message: '0/1 nodes are available: 1 Insufficient memory.',
            },
          ],
        },
  };
}

function nodeOf(m) {
  const memory = `${m.type.memory * 1024 - KEPT_MB}Mi`;
  return {
    apiVersion: 'v1',
    kind: 'Node',
    metadata: {
      name: m.name,
      uid: m.name,
      creationTimestamp: iso(m.since),
      labels: {
        'kubernetes.io/hostname': m.name,
        'kubernetes.io/arch': 'amd64',
        'node.kubernetes.io/instance-type': m.type.name,
        ...(m.control
          ? { 'node-role.kubernetes.io/control-plane': 'true' }
          : {}),
      },
      annotations: {},
    },
    spec: {},
    status: {
      allocatable: { cpu: String(m.type.cores), memory, pods: '110' },
      capacity: {
        cpu: String(m.type.cores),
        memory: `${m.type.memory * 1024}Mi`,
        pods: '110',
      },
      conditions: [
        { type: 'Ready', status: 'True', lastTransitionTime: iso(m.since) },
      ],
      addresses: [
        { type: 'InternalIP', address: m.ip },
        { type: 'Hostname', address: m.name },
      ],
      nodeInfo: {
        kubeletVersion: 'v1.35.1+k3s1',
        osImage: 'Ubuntu 24.04 LTS',
        architecture: 'amd64',
        operatingSystem: 'linux',
        containerRuntimeVersion: '',
        kernelVersion: '',
        kubeProxyVersion: '',
        machineID: '',
        systemUUID: '',
        bootID: '',
      },
    },
  };
}

const workloads = (kind, state, master, now) => {
  const { pods } = placement(state, master, now);
  return APPS.filter((a) => a.workload === kind).map((app) => {
    const mine = pods.filter((p) => p.app === app);
    const ready = mine.filter((p) => p.server).length;
    return {
      metadata: {
        name: app.slug,
        namespace: NAMESPACE,
        uid: app.id,
        labels: labels(app),
        generation: 1,
        creationTimestamp: iso(now - 24 * 86_400_000),
      },
      spec: {
        replicas: mine.length,
        selector: { matchLabels: { app: app.slug } },
        template: {
          metadata: { labels: labels(app) },
          spec: { containers: podOf(state, mine[0], now).spec.containers },
        },
      },
      status: {
        observedGeneration: 1,
        replicas: mine.length,
        readyReplicas: ready,
        availableReplicas: ready,
        updatedReplicas: mine.length,
      },
    };
  });
};

const list = (kind, items, apiVersion = 'v1') => ({
  kind,
  apiVersion,
  metadata: { resourceVersion: '1' },
  items,
});
const resources = (groupVersion, kinds) => () => ({
  kind: 'APIResourceList',
  apiVersion: 'v1',
  groupVersion,
  resources: kinds.map((kind) => ({
    name: kind === 'StorageClass' ? 'storageclasses' : `${kind.toLowerCase()}s`,
    singularName: kind.toLowerCase(),
    namespaced: true,
    kind,
    verbs: ['get', 'list'],
  })),
});
const empty = (kind, apiVersion) => () => list(kind, [], apiVersion);

/**
 * Every question the simulated cluster answers, and nothing else. A path that is
 * not here is refused and noted: `test/simulation.test.js` and the image check fail on
 * the first one, so a new dependency of Flui on a real cluster is seen at once.
 */
const READS = [
  [
    /^\/api\/v1\/nodes$/,
    ({ state, master, now }) =>
      list('NodeList', machines(state, master, now).map(nodeOf)),
  ],
  [
    /^\/api\/v1\/nodes\/([^/]+)$/,
    ({ state, master, now }, [name]) => {
      const m = machines(state, master, now).find((e) => e.name === name);
      return m ? nodeOf(m) : null;
    },
  ],
  [
    /^\/api\/v1\/pods$/,
    ({ state, master, now, query }) => {
      const pods = placement(state, master, now).pods.map((p) =>
        podOf(state, p, now),
      );
      const phase = /status\.phase=(\w+)/.exec(
        query.get('fieldSelector') ?? '',
      )?.[1];
      return list(
        'PodList',
        phase ? pods.filter((p) => p.status.phase === phase) : pods,
      );
    },
  ],
  [
    /^\/api\/v1\/namespaces\/([^/]+)\/pods$/,
    ({ state, master, now }, [namespace]) =>
      list(
        'PodList',
        namespace === NAMESPACE
          ? placement(state, master, now).pods.map((p) => podOf(state, p, now))
          : [],
      ),
  ],
  [
    /^\/api\/v1$/,
    resources('v1', [
      'Namespace',
      'Node',
      'Pod',
      'Event',
      'ConfigMap',
      'Secret',
      'Service',
      'PersistentVolumeClaim',
    ]),
  ],
  [
    /^\/api\/v1\/namespaces$/,
    () =>
      list('NamespaceList', [
        {
          metadata: { name: NAMESPACE, labels: {} },
          status: { phase: 'Active' },
        },
      ]),
  ],
  [/^\/api\/v1\/namespaces\/[^/]+\/events$/, empty('EventList')],
  [/^\/api\/v1\/namespaces\/[^/]+\/configmaps$/, empty('ConfigMapList')],
  [/^\/api\/v1\/namespaces\/[^/]+\/secrets$/, empty('SecretList')],
  [
    /^\/api\/v1(\/namespaces\/[^/]+)?\/persistentvolumeclaims$/,
    empty('PersistentVolumeClaimList'),
  ],
  [
    /^\/api\/v1\/nodes\/([^/]+)\/proxy\/stats\/summary$/,
    ({ state, master, now }, [name]) => {
      const m = machines(state, master, now).find((e) => e.name === name);
      if (!m) return null;
      const capacityBytes = m.type.disk * 1024 ** 3;
      const usedBytes = Math.round(
        capacityBytes * (m.control ? DISK_USED.control : DISK_USED.worker),
      );
      return {
        node: {
          nodeName: m.name,
          fs: {
            time: iso(now),
            capacityBytes,
            usedBytes,
            availableBytes: capacityBytes - usedBytes,
          },
        },
        pods: [],
      };
    },
  ],
  [
    /^\/apis\/apps\/v1$/,
    resources('apps/v1', ['Deployment', 'StatefulSet', 'DaemonSet']),
  ],
  [/^\/apis\/batch\/v1$/, resources('batch/v1', ['Job', 'CronJob'])],
  [
    /^\/apis\/apps\/v1\/deployments$/,
    ({ state, master, now }) =>
      list(
        'DeploymentList',
        workloads('deployment', state, master, now),
        'apps/v1',
      ),
  ],
  [
    /^\/apis\/apps\/v1\/statefulsets$/,
    ({ state, master, now }) =>
      list(
        'StatefulSetList',
        workloads('statefulset', state, master, now),
        'apps/v1',
      ),
  ],
  [
    /^\/apis\/apps\/v1\/namespaces\/([^/]+)\/(deployment|statefulset)s\/([^/]+)$/,
    ({ state, master, now }, [namespace, kind, name]) => {
      const found =
        namespace === NAMESPACE &&
        workloads(kind, state, master, now).find(
          (w) => w.metadata.name === name,
        );
      return found
        ? {
            apiVersion: 'apps/v1',
            kind: kind === 'deployment' ? 'Deployment' : 'StatefulSet',
            ...found,
          }
        : null;
    },
  ],
  [/^\/apis\/apps\/v1\/daemonsets$/, empty('DaemonSetList', 'apps/v1')],
  [
    /^\/apis\/apps\/v1\/namespaces\/([^/]+)\/(deployment|statefulset)s$/,
    ({ state, master, now }, [namespace, kind]) =>
      list(
        kind === 'deployment' ? 'DeploymentList' : 'StatefulSetList',
        namespace === NAMESPACE ? workloads(kind, state, master, now) : [],
        'apps/v1',
      ),
  ],
  [
    /^\/apis\/batch\/v1\/namespaces\/[^/]+\/jobs$/,
    empty('JobList', 'batch/v1'),
  ],
  [
    /^\/apis\/batch\/v1\/namespaces\/[^/]+\/cronjobs$/,
    empty('CronJobList', 'batch/v1'),
  ],
  [
    /^\/apis\/metrics\.k8s\.io\/v1beta1\/namespaces\/([^/]+)\/pods$/,
    ({ state, master, now }, [namespace]) =>
      list(
        'PodMetricsList',
        namespace !== NAMESPACE
          ? []
          : placement(state, master, now)
              .pods.filter((p) => p.server)
              .map(({ app, index }) => ({
                metadata: { name: podName(app, index), namespace },
                timestamp: iso(now),
                window: '20s',
                containers: [
                  {
                    name: app.slug,
                    usage: {
                      cpu: `${Math.round(app.cpuM * 0.55)}m`,
                      memory: `${Math.round(app.memMb * 0.7)}Mi`,
                    },
                  },
                ],
              })),
        'metrics.k8s.io/v1beta1',
      ),
  ],
  [/^\/apis\/batch\/v1\/jobs$/, empty('JobList', 'batch/v1')],
  [/^\/apis\/batch\/v1\/cronjobs$/, empty('CronJobList', 'batch/v1')],
  [
    /^\/apis\/metrics\.k8s\.io\/v1beta1\/nodes$/,
    ({ state, master, now }) =>
      list(
        'NodeMetricsList',
        placement(state, master, now).machines.map((m) => ({
          metadata: { name: m.name },
          timestamp: iso(now),
          window: '20s',
          usage: {
            cpu: `${Math.round((m.type.cores * 1000 - m.cpuM) * 0.6)}m`,
            memory: `${Math.round((m.type.memory * 1024 - KEPT_MB - m.memMb) * 0.85)}Mi`,
          },
        })),
        'metrics.k8s.io/v1beta1',
      ),
  ],
];

/** Parts a cluster may be without, and this one is: Flui asks, and is told so. */
const ABSENT = [
  /^\/apis\/apiextensions\.k8s\.io\/v1$/,
  /^\/api\/v1\/namespaces\/[^/]+\/(configmaps|secrets|services)\/[^/]+$/,
  /^\/apis\/cert-manager\.io\/v1$/,
  /^\/apis\/autoscaling\/v2$/,
  /^\/apis\/storage\.k8s\.io\/v1\/storageclasses\/flui-replicated$/,
];

/** `master` is the server the demo starts with; it is a row in Flui, not a purchase. */
function clusterHandler(state, master) {
  return async function answer(req, res) {
    const url = new URL(req.url, 'http://simulation');
    const path = decodeURIComponent(url.pathname);
    req.resume();
    if (req.method === 'GET') {
      for (const [pattern, build] of READS) {
        const match = pattern.exec(path);
        if (!match) continue;
        const body = build(
          { state, master, now: state.now(), query: url.searchParams },
          match.slice(1),
        );
        if (body) return send(res, 200, body);
        return send(res, 404, {
          kind: 'Status',
          status: 'Failure',
          reason: 'NotFound',
          code: 404,
          message: 'not found in the simulation',
        });
      }
    }
    if (req.method === 'GET' && ABSENT.some((pattern) => pattern.test(path))) {
      return send(res, 404, {
        kind: 'Status',
        status: 'Failure',
        reason: 'NotFound',
        code: 404,
        message: 'not installed on this cluster',
      });
    }
    state.note('cluster', `${req.method} ${path}`);
    return send(res, req.method === 'GET' ? 404 : 403, {
      kind: 'Status',
      status: 'Failure',
      reason: req.method === 'GET' ? 'NotFound' : 'Forbidden',
      code: req.method === 'GET' ? 404 : 403,
      message: 'not part of the simulation',
    });
  };
}

module.exports = { clusterHandler };
