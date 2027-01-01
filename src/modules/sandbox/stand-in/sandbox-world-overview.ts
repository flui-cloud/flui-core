/** The example cluster itself, and the readings its own pages open with. */
import {
  CLUSTER_ID,
  CLUSTER_NAME,
  daysAgo,
  hoursAgo,
  inDays,
  MACHINES,
  mark,
  PROVIDER,
  REGION,
  SandboxStandInQuery,
  ZONE_NAME,
} from './sandbox-world-core';
import { exampleBackupDestinations } from './sandbox-world-backups';
import { exampleDnsZones } from './sandbox-world';
import { MACHINES_SINCE_DAYS } from './sandbox-world-fleet';
import { BOUNDS } from './sandbox-world-scaling';
import {
  CPU_MILLICORES,
  exampleClusterNodes,
  MEMORY_MI,
} from './sandbox-world-scaling-fleet';
import { WORLD_SERVERS, worldRequested } from './sandbox-world-topology-data';
import { exampleFleetMetrics } from './sandbox-world-telemetry';

export function exampleCluster(now: number) {
  return mark({
    id: CLUSTER_ID,
    name: CLUSTER_NAME,
    provider: PROVIDER,
    region: REGION,
    nodeSize: 'cx43',
    nodeCount: MACHINES.length,
    status: 'ready',
    clusterType: 'workload',
    autoscalingEnabled: true,
    minNodes: BOUNDS.min,
    maxNodes: BOUNDS.max,
    k3sVersion: 'v1.31.4+k3s1',
    nodes: exampleClusterNodes(now),
    providerState: 'all_running',
    createdAt: daysAgo(now, MACHINES_SINCE_DAYS),
    updatedAt: hoursAgo(now, 4),
  });
}

export const exampleClusters = (now: number) => [exampleCluster(now)];

/** The room left on the two servers that take applications. */
export function exampleResourceAvailability(
  _now: number,
  query?: SandboxStandInQuery,
) {
  const workers = MACHINES.filter((m) => m.role === 'worker');
  const total = workers.reduce(
    (sum, m) => ({
      cpu: sum.cpu + CPU_MILLICORES[m.productName],
      memory: sum.memory + MEMORY_MI[m.productName],
    }),
    { cpu: 0, memory: 0 },
  );
  const used = WORLD_SERVERS.filter(
    (s) => s.clusterId === CLUSTER_ID && s.role === 'worker',
  )
    .map(worldRequested)
    .reduce(
      (sum, r) => ({ cpu: sum.cpu + r.cpuM, memory: sum.memory + r.memMi }),
      { cpu: 0, memory: 0 },
    );
  const amount = (of: { cpu: number; memory: number }) => ({
    cpu: `${of.cpu}m`,
    memory: `${of.memory}Mi`,
  });
  return mark({
    canDeploy: true,
    reason: null,
    profile: typeof query?.profile === 'string' ? query.profile : null,
    required: { cpu: '250m', memory: '256Mi' },
    available: amount({
      cpu: total.cpu - used.cpu,
      memory: total.memory - used.memory,
    }),
    total: amount(total),
    used: amount(used),
    autoscalingEnabled: true,
    actuation: 'automatic',
  });
}

const THRESHOLDS = {
  scaleUpMemoryPct: 80,
  scaleUpCpuPct: 75,
  warnMemoryPct: 75,
  dangerMemoryPct: 90,
  warnCpuPct: 70,
  dangerCpuPct: 85,
  cooldownSeconds: 300,
};

export function exampleAutoscaleStatus(now: number) {
  const { current } = exampleFleetMetrics(now).fleet;
  return mark({
    clusterId: CLUSTER_ID,
    autoscalingEnabled: true,
    minNodes: BOUNDS.min,
    maxNodes: BOUNDS.max,
    currentNodes: MACHINES.length,
    metrics: {
      memoryPct: current.memoryPercent,
      cpuPct: current.cpuPercent,
    },
    unschedulable: null,
    warning: 'NONE',
    warningMessage: null,
    actuation: 'automatic',
    actuationMessage:
      'Flui adds a server when the applications no longer fit, within the limits of the group.',
    nodeProvisioning: true,
    driven: true,
    effectiveThresholds: THRESHOLDS,
  });
}

export const exampleAutoscaleDefaults = () =>
  mark({ ...THRESHOLDS, defaultMinNodes: 1, defaultMaxNodes: 3 });

export const exampleMaintenanceWindow = () =>
  mark({
    window: null,
    nextOpening: null,
    says: 'No maintenance window: changes that restart something can only be applied now.',
  });

export const exampleEgressPolicy = () =>
  mark({
    open: true,
    ports: [],
    summary: 'Outbound traffic is open on every port.',
  });

export const exampleCertificateIssuers = () =>
  ['letsencrypt-prod', 'letsencrypt-staging'].map((name) =>
    mark({ name, ready: true, solverType: 'http01', message: null }),
  );

export function exampleClusterDnsZones(now: number) {
  const [dnsZone] = exampleDnsZones(now);
  return [
    mark({
      id: 'example-cluster-zone-1',
      clusterId: CLUSTER_ID,
      dnsZoneId: dnsZone.id,
      dnsZone,
      certificateProvider: 'letsencrypt-prod',
      acmeEmail: null,
      wildcardCertificate: true,
      reconciliationStatus: 'IN_SYNC',
      lastReconciliationAt: hoursAgo(now, 1),
      errorMessage: null,
      createdAt: daysAgo(now, 25),
      updatedAt: daysAgo(now, 2),
    }),
  ];
}

export const exampleClusterCapabilities = () =>
  mark({
    clusterId: CLUSTER_ID,
    hasDnsZone: true,
    hasWildcardIssuer: true,
    canAutoAssignDomain: true,
    hasInternalHosting: true,
    internalHostingMissing: [],
  });

const platformAddress = (now: number, name: string) =>
  mark({
    applicationId: null,
    endpointId: null,
    domain: `${name}.${ZONE_NAME}`,
    ingressConfigured: true,
    certConfigured: true,
    certStatus: 'issued',
    certMessage: null,
    stagingCertConfigured: false,
    prodCertConfigured: true,
    synced: true,
    syncedDomain: `${name}.${ZONE_NAME}`,
    lastSyncedAt: hoursAgo(now, 1),
    certExpiresAt: inDays(now, 61),
  });

export const exampleSystemDns = (now: number) =>
  mark({
    fluiApi: platformAddress(now, 'flui'),
    fluiWeb: platformAddress(now, 'flui'),
    zitadel: platformAddress(now, 'login'),
  });

export const exampleAdvice = () =>
  mark({ preamble: '', advice: [], needsReview: [], conflicts: [] });

export const exampleWildcard = () =>
  mark({
    status: 'active',
    fqdn: `*.${ZONE_NAME}`,
    hostnamePattern: `*.${ZONE_NAME}`,
    expectedValue: '203.0.113.11',
    actualValue: '203.0.113.11',
  });

export const exampleAcmeResolvers = () =>
  mark({
    pinned: false,
    nameservers: null,
    says: 'Certificates are checked through the servers\u2019 own name resolution.',
    changed: false,
  });

export const exampleNameServers = () =>
  mark({
    choice: { source: 'addresses', servers: ['9.9.9.10', '1.1.1.1'] },
    says: '9.9.9.10 (Quad9), 1.1.1.1 (Cloudflare)',
    ready: 'quad9-cloudflare',
    nameServers: [
      { address: '9.9.9.10', name: 'Quad9' },
      { address: '1.1.1.1', name: 'Cloudflare' },
    ],
    warning: null,
    canChange: false,
    whyNot: 'This is an example cluster.',
    servers: [],
    change: null,
  });

/** On, with nobody waiting to join: Topology is where its members are drawn. */
export const exampleFluiNetwork = () =>
  mark({
    enabled: true,
    source: 'default',
    unavailable: null,
    hub: null,
    hubs: [],
    hubProblem: null,
    hubWarning: null,
    members: [],
  });

export const examplePlatformBackup = (now: number) =>
  mark({ ready: true, checkedAt: hoursAgo(now, 1), conditions: [] });

export const exampleRebuild = () => mark({ rebuild: null });

export function exampleClusterProtection(now: number) {
  const [destination] = exampleBackupDestinations(now);
  return mark({
    clusterId: CLUSTER_ID,
    protected: true,
    destinationId: destination.id,
    replicaDestinationId: null,
    cronSchedule: '0 3 * * *',
    retentionDays: 30,
    beforeDeploy: false,
    sameProviderAck: false,
    since: daysAgo(now, 24),
    lastReconciledAt: hoursAgo(now, 1),
    applications: [],
    needsDecision: [],
  });
}
