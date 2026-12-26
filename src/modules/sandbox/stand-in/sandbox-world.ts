/**
 * The example world a guest is shown where the real thing is not theirs to see.
 *
 * Sections like providers, networks, firewalls, DNS zones and backups belong to
 * the instance being borrowed. Refusing them wholesale loses the part of the
 * product a person evaluating Flui most wants to look at, so instead they are
 * answered from here.
 *
 * Five things hold this file together, and breaking any of them breaks the point
 * of it:
 *
 * 1. **It is not state.** Nothing here is written to a table. A fake provider in
 *    the database would be picked up by the reconcilers, which would try to talk
 *    to it, and a fake cluster would become a nameable target. This is a service
 *    that answers, not something that exists.
 * 2. **It is one world.** One main cluster with its machines, one network, a
 *    firewall whose rules name those machines, a zone with its records, a couple
 *    of backups of the workload that runs on them; around it the smaller clusters
 *    the Topology page draws (`sandbox-world-topology-data.ts`). Sections that do not agree
 *    with each other read as broken rather than as a demonstration.
 * 3. **It is alive.** Every date is computed from `now`. A backup pinned to a
 *    fixed date is the oldest thing in the demo within a week.
 * 4. **It is declared.** Every object carries `sandboxExample: true`, so a
 *    caller reading a single element still knows. The response also carries the
 *    level header. There is no silent stand-in.
 * 5. **It never invents a secret.** No access keys, no SSH keys, no kubeconfig,
 *    no secret values — not even made-up ones. A fake credential is still a
 *    string shaped like a credential: it teaches the interface to print one, and
 *    in a screenshot it cannot be told from a real leak. The sections say those
 *    objects exist; they never show a value.
 *
 * Names are plausible on purpose. Mangling them would spoil the demonstration
 * without adding any honesty — the label is what does that job.
 */

import { createHash } from 'node:crypto';
import {
  CLUSTER_ID,
  CLUSTER_NAME,
  daysAgo,
  EXAMPLE_REGION,
  hoursAgo,
  inDays,
  mark,
  MACHINES,
  minutesAgo,
  NETWORK_RANGE,
  ORG_NAME,
  PROVIDER,
  REGION,
  SUBNET_RANGE,
  ZONE_NAME,
} from './sandbox-world-core';
import {
  WORLD_CLUSTERS,
  WORLD_SERVERS,
  exampleProviderId,
} from './sandbox-world-topology-data';

export { SANDBOX_EXAMPLE_FLAG } from './sandbox-world-core';

export function exampleProviderConfigurations(now: number) {
  return [
    mark({
      id: 'example-provider-config-1',
      provider: PROVIDER,
      // `active` is what the interface counts as a working provider.
      status: 'active',
      isActive: true,
      enabledRegions: [REGION],
      availableRegions: [EXAMPLE_REGION],
      credentialsType: 'api_key',
      credentialsExpiresAt: null,
      lastHealthCheck: minutesAgo(now, 7),
      metadata: { accountName: ORG_NAME },
      createdAt: daysAgo(now, 26),
      updatedAt: hoursAgo(now, 5),
    }),
  ];
}

/** Every machine of the example fleet, on whichever provider runs its cluster. */
export function exampleInstances(now: number) {
  return {
    data: WORLD_SERVERS.map((server, index) => {
      const cluster = WORLD_CLUSTERS.find((c) => c.id === server.clusterId)!;
      const machine = MACHINES.find((m) => m.id === server.id);
      const publicIp = machine?.publicIp ?? `203.0.113.${100 + index}`;
      const privateIp = machine?.privateIp ?? `10.20.${index}.11`;
      return mark({
        id: server.id,
        userId: 'example',
        name: server.name,
        displayName: server.name,
        type: 'cloud',
        provider: cluster.provider,
        providerId: exampleProviderId(server.id),
        status: 'running',
        dataCenter: `${cluster.region}-dc1`,
        region: cluster.region,
        regionName: cluster.regionName,
        cpuCores: server.cpuCores,
        ramMb: server.ramMb,
        diskMb: server.ramMb * 10,
        architecture: server.architecture,
        osType: 'Ubuntu 24.04',
        productName: server.serverType.toUpperCase(),
        productType: 'shared-vcpu',
        ownership: 'self',
        // The interface reads `ipConfig.v4.ip`. These addresses are in the
        // documentation range (RFC 5737) and belong to nothing.
        ipConfig: {
          v4: {
            ip: publicIp,
            gateway: '203.0.113.1',
            netmaskCidr: 32,
          },
        },
        additionalIps: [privateIp],
        createdAt: daysAgo(now, 26),
        updatedAt: minutesAgo(now, 4),
      });
    }),
    partialErrors: [],
  };
}

export function exampleVNets(now: number) {
  const vnets = [
    mark({
      id: 'example-vnet-1',
      providerResourceId: 'example-net-1',
      name: 'production-net',
      provider: PROVIDER,
      ipRange: NETWORK_RANGE,
      status: 'ACTIVE',
      labels: [{ key: 'managed-by', value: 'flui' }],
      subnets: [
        mark({
          id: 'example-subnet-1',
          name: 'production-subnet',
          ipRange: SUBNET_RANGE,
          region: REGION,
          type: 'cloud',
          vnetId: 'example-vnet-1',
          networkZone: 'eu-central',
          gateway: '10.10.0.1',
          attachedServerIds: MACHINES.map((machine) => machine.id),
        }),
      ],
      routes: [],
      attachedServers: MACHINES.length,
      createdAt: daysAgo(now, 26),
      updatedAt: daysAgo(now, 26),
    }),
  ];
  return { vnets, total: vnets.length };
}

/**
 * The rules of the example firewall. Applied as written: the record says what
 * was asked for and what reached the machines, and here they are the same.
 */
export const FIREWALL_RULES = [
  {
    id: 'allow-https',
    direction: 'in' as const,
    protocol: 'tcp' as const,
    port: '443',
    sourceIps: ['0.0.0.0/0', '::/0'],
    description: 'HTTPS from anywhere',
  },
  {
    id: 'allow-http',
    direction: 'in' as const,
    protocol: 'tcp' as const,
    port: '80',
    sourceIps: ['0.0.0.0/0', '::/0'],
    description: 'HTTP, redirected to HTTPS',
  },
  {
    id: 'allow-kube-api',
    direction: 'in' as const,
    protocol: 'tcp' as const,
    port: '6443',
    sourceIps: [SUBNET_RANGE],
    description: 'Kubernetes API, inside the network only',
  },
  {
    id: 'allow-ssh',
    direction: 'in' as const,
    protocol: 'tcp' as const,
    port: '22',
    sourceIps: [SUBNET_RANGE],
    description: 'SSH, inside the network only',
  },
];

/**
 * Computed from the rules above the way the real record computes it, rather
 * than typed in: a hash is not a secret, but a made-up one is a string that
 * proves nothing.
 */
const FIREWALL_RULES_HASH = createHash('sha256')
  .update(JSON.stringify(FIREWALL_RULES))
  .digest('hex');

export function exampleFirewalls(now: number) {
  return [
    mark({
      id: 'example-firewall-1',
      name: 'production-firewall',
      provider: PROVIDER,
      providerFirewallId: 'example-fw-1',
      clusterId: CLUSTER_ID,
      reconciliationStatus: 'IN_SYNC',
      coverageStatus: 'FULL',
      hasDrift: false,
      // The rules are applied to the machines above. Sections that do not agree
      // with each other read as broken rather than as a demonstration.
      clusterInfo: {
        clusterName: CLUSTER_NAME,
        clusterStatus: 'ready',
        totalNodes: MACHINES.length,
        readyNodes: MACHINES.length,
        nodes: MACHINES.map((m) => ({
          nodeId: m.id,
          serverName: m.name,
          nodeType: m.role,
          status: 'ready',
          ipAddress: m.privateIp,
        })),
      },
      desiredRules: FIREWALL_RULES.map((rule) => mark(rule)),
      lastAppliedRules: FIREWALL_RULES.map((rule) => mark(rule)),
      desiredHash: FIREWALL_RULES_HASH,
      lastAppliedHash: FIREWALL_RULES_HASH,
      hostLayer: {
        applicable: true,
        enabled: true,
        state: 'applied',
        reason: null,
        appliedAt: daysAgo(now, 3),
        appliedNodes: MACHINES.length,
        lastAttemptAt: daysAgo(now, 3),
      },
      lastReconciliationAt: minutesAgo(now, 12),
      createdAt: daysAgo(now, 26),
      updatedAt: minutesAgo(now, 12),
    }),
  ];
}

/**
 * The cluster's firewall, asked for by the cluster page: the record carries the
 * id it was asked for and is otherwise the example firewall, rules and all.
 */
export function exampleClusterFirewall(
  now: number,
  _query?: unknown,
  params?: Record<string, string | undefined>,
) {
  const [firewall] = exampleFirewalls(now);
  return { ...firewall, clusterId: params?.clusterId ?? CLUSTER_ID };
}

export function exampleDnsZones(now: number) {
  return [
    mark({
      id: 'example-zone-1',
      providerZoneId: 'example-zone-1',
      zoneName: ZONE_NAME,
      dnsProvider: PROVIDER,
      description: 'The zone the example applications are published under.',
      recordTtlSeconds: 300,
      recordCount: 6,
      replicas: [],
      assignedClusters: [mark({ id: CLUSTER_ID, name: CLUSTER_NAME })],
      wildcardCertificate: {
        status: 'valid',
        issuer: "Let's Encrypt",
        expiresAt: inDays(now, 67),
      },
      createdAt: daysAgo(now, 26),
      updatedAt: hoursAgo(now, 9),
    }),
  ];
}
