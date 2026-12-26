/**
 * The production cluster of the example world, condensed to what a sentence in
 * a chat can carry. Built from the same functions the demo's screens are, with
 * the clock pinned and every moving figure left out, so the public MCP server
 * and the page it links to never describe two different clusters.
 */
import {
  exampleFirewalls,
  exampleVNets,
  FIREWALL_RULES,
} from './sandbox-world';
import {
  APPS,
  CLUSTER_ID,
  CLUSTER_NAME,
  MACHINES,
  ORG_NAME,
  PROVIDER,
  REGION_NAME,
} from './sandbox-world-core';
import { CURRENCY, SERVER_PRICES } from './sandbox-world-fleet';
import {
  exampleScalingGroup,
  exampleScalingPreview,
} from './sandbox-world-scaling';
import { exampleClusterScalingDecisions } from './sandbox-world-scaling-decisions';
import { exampleTopology } from './sandbox-world-topology';

const CLOCK = Date.UTC(2026, 0, 1);

type Price = { hourlyNet: number; monthlyNet: number };

const priceOf = (serverType: string): Price | undefined =>
  (SERVER_PRICES as Record<string, Price>)[serverType.toUpperCase()];

export function exportTryWorld() {
  const topology = exampleTopology(CLOCK);
  const servers = topology.servers.filter((s) => s.clusterId === CLUSTER_ID);
  const apps = topology.apps.filter((a) => a.clusterId === CLUSTER_ID);
  const nameOfServer = new Map(servers.map((s) => [s.id, s.nodeName]));
  const nameOfApp = new Map(apps.map((a) => [a.id, a.name]));
  const [vnet] = exampleVNets(CLOCK).vnets;
  const [firewall] = exampleFirewalls(CLOCK);
  const params = { id: 'example-scaling-group-1', clusterId: CLUSTER_ID };
  const group = exampleScalingGroup(CLOCK, {}, params)!;
  const preview = exampleScalingPreview(CLOCK, {}, params)!;
  const price = priceOf(preview.chosen.shape);

  return {
    organisation: ORG_NAME,
    cluster: {
      name: CLUSTER_NAME,
      provider: PROVIDER,
      region: REGION_NAME,
    },
    servers: MACHINES.map((m) => ({
      name: m.name,
      role: m.role === 'master' ? 'control' : 'applications',
      type: m.productName,
      cpuCores: m.cpuCores,
      memoryGb: m.ramMb / 1024,
      privateIp: m.privateIp,
    })),
    applications: apps.map((a) => ({
      name: a.name,
      category: a.category,
      status: a.status,
      note: a.statusReason,
      public: a.exposure === 'public',
      copies: a.replicas.map((r) => ({
        server: nameOfServer.get(r.serverId)!,
        count: r.count,
      })),
    })),
    connections: topology.links
      .filter((l) => nameOfApp.has(l.to.appId!))
      .map((l) => ({
        from: l.from.appId ? nameOfApp.get(l.from.appId)! : 'Internet',
        to: nameOfApp.get(l.to.appId!)!,
      })),
    network: {
      name: vnet.name,
      range: vnet.ipRange,
      subnets: vnet.subnets.map((s) => ({ name: s.name, range: s.ipRange })),
      attachedServers: vnet.attachedServers,
    },
    firewall: {
      name: firewall.name,
      appliesTo: `every server of the ${CLUSTER_NAME} cluster, new ones included`,
      rules: FIREWALL_RULES.map((r) => ({
        port: r.port,
        protocol: r.protocol,
        from: r.sourceIps.includes('0.0.0.0/0')
          ? 'anywhere'
          : r.sourceIps.join(', '),
        description: r.description,
      })),
    },
    scaling: {
      group: group.name,
      minServers: group.bounds.min,
      maxServers: group.bounds.max,
      monthlyCeiling: group.limits.maxMonthlyCost,
      currency: CURRENCY,
      nextServer: {
        type: preview.chosen.shape.toUpperCase(),
        monthlyPrice: price?.monthlyNet ?? null,
        hourlyPrice: preview.chosen.hourlyEur,
      },
      history: exampleClusterScalingDecisions(CLOCK, {})
        .filter((d) => d.outcome !== 'declined')
        .map((d) => ({ saw: d.saw, did: d.did, why: d.why })),
    },
    appInTrouble: APPS.find((a) => a.slug === 'worker')!.name,
  };
}
