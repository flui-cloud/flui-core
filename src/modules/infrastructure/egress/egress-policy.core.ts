import { CLUSTER_RESERVED_CIDRS } from '../networking/wireguard-address-pool';

export const EGRESS_PROTOCOLS = ['TCP', 'UDP'] as const;
export type EgressProtocol = (typeof EGRESS_PROTOCOLS)[number];

export interface EgressPort {
  port: number;
  protocol: EgressProtocol;
}

/**
 * Which ports the applications on a cluster may reach outside it. Null on the
 * cluster means open, which is every installation until an administrator
 * decides otherwise.
 */
export interface EgressPolicy {
  ports: EgressPort[];
}

export const EGRESS_POLICY_NAME = 'flui-egress';
export const SANDBOX_LABEL = 'flui.cloud/sandbox';
/** On the space of a temporary instance: the instance it belongs to. */
export const INSTANCE_LABEL = 'flui.cloud/instance';
/** On the space of an instance whose code is not trusted: no way out at all, unless whoever made it chose one for it. */
export const UNTRUSTED_LABEL = 'flui.cloud/untrusted';
/** On the pods that work on the data of an instance: they reach its own pods and nothing else. */
export const DATA_JOB_LABEL = 'flui.cloud/instance-data';

/** On the pods that prepare the data of a permanent copy, with its stack: what its project may reach is not for them. */
export const CLONE_DATA_LABEL = 'flui.cloud/clone-data';

/** On a space made for one load of a backup, with its run: it goes when the load is over. */
export const COPY_SPACE_LABEL = 'flui.cloud/copy-space';
export const WORKSPACE_LABEL = 'flui.cloud/workspace';

/** Platform namespaces carry this label from the installer and are never fenced. */
export function isSystemNamespace(
  labels: Record<string, string> | undefined,
): boolean {
  return labels?.['flui.cloud/scope'] === 'system';
}

export const PRIVATE_RANGES = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '127.0.0.0/8',
  '100.64.0.0/10',
  '198.18.0.0/15',
];

const IPV4_CIDR = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;

/**
 * What a guest area may never reach even though it is on the internet: the
 * cluster's own nodes, whose host services (the API server, the exporters,
 * the shared storage) answer on their public addresses too, and an overlay
 * pool an operator placed outside the private ranges.
 */
export function guestExceptions(
  nodeAddresses: string[],
  overlayPool?: string | null,
): string[] {
  const hosts = nodeAddresses
    .map((a) => a?.trim())
    .filter((a): a is string => !!a && /^(\d{1,3}\.){3}\d{1,3}$/.test(a))
    .map((a) => `${a}/32`);
  const pool = overlayPool?.trim();
  return [
    ...new Set([
      ...PRIVATE_RANGES,
      ...(pool && IPV4_CIDR.test(pool) ? [pool] : []),
      ...hosts,
    ]),
  ];
}

/** `80, 443, 53/udp` → ports; TCP unless a protocol is written after a slash. */
export function parseEgressPorts(spec: string): EgressPort[] {
  const ports: EgressPort[] = [];
  for (const raw of spec.split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const [num, proto = 'tcp'] = entry.split('/');
    const port = Number(num);
    const protocol = proto.trim().toUpperCase();
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`"${entry}" is not a port between 1 and 65535`);
    }
    if (!(EGRESS_PROTOCOLS as readonly string[]).includes(protocol)) {
      throw new Error(`"${entry}": the protocol must be tcp or udp`);
    }
    ports.push({ port, protocol: protocol as EgressProtocol });
  }
  return normalizeEgressPorts(ports);
}

export function normalizeEgressPorts(ports: EgressPort[]): EgressPort[] {
  const seen = new Map<string, EgressPort>();
  for (const p of ports) seen.set(`${p.port}/${p.protocol}`, p);
  return [...seen.values()].sort(
    (a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol),
  );
}

export function formatEgressPorts(ports: EgressPort[]): string {
  return ports
    .map((p) => (p.protocol === 'TCP' ? `${p.port}` : `${p.port}/udp`))
    .join(', ');
}

/** What a person or an agent is told about the rule their applications live under. */
export function describeEgress(
  policy: EgressPolicy | null,
  guest = false,
): string {
  if (!policy) {
    return guest
      ? 'Outbound traffic is open on every port but 25: send mail through a provider, on 465 or 587.'
      : 'Outbound traffic is open on every port.';
  }
  if (policy.ports.length === 0) {
    return 'Outbound traffic leaving the cluster is closed on every port; ask your administrator to open one.';
  }
  return `Outbound traffic leaving the cluster is allowed on ports ${formatEgressPorts(policy.ports)}; for any other port ask your administrator.`;
}

/** The same, for a temporary instance that does not reach the internet. */
export function describeInstanceEgress(
  mode: 'listed' | 'closed',
  ports: EgressPort[],
): string {
  if (mode === 'closed') {
    return 'The network of this temporary instance is closed: it reaches nothing outside of its own applications and of what its stack shares with it.';
  }
  const only =
    'This temporary instance reaches only the addresses listed for it';
  return ports.length
    ? `${only}, each on its own ports, which are among ${formatEgressPorts(ports)}. The list is on the instance.`
    : `${only}, and none of them is open now: the cluster does not let applications out on their ports, or they are its own servers.`;
}

/**
 * The traffic that never counts as leaving: the cluster's pods and services,
 * and the private network between its nodes.
 */
export function clusterInternalCidrs(nodeNetwork?: string | null): string[] {
  return [...CLUSTER_RESERVED_CIDRS, ...(nodeNetwork ? [nodeNetwork] : [])];
}

/**
 * What a guest area may reach while no rule is set: every port but 25, where
 * mail is handed from server to server. A stranger's container there gets the
 * installation's addresses listed as a source of spam; a mail provider is
 * reached with an account, on 465 or 587, and stays open.
 */
const GUEST_DEFAULT_PORTS = `        - protocol: TCP
          port: 1
          endPort: 24
        - protocol: TCP
          port: 26
          endPort: 65535
        - protocol: UDP
          port: 1
          endPort: 65535`;

function portLines(ports: EgressPort[]): string {
  return ports
    .map((p) => `        - protocol: ${p.protocol}\n          port: ${p.port}`)
    .join('\n');
}

/** Every pod, or every one without this label. */
export const allBut = (label?: string): Record<string, unknown> =>
  label ? { matchExpressions: [{ key: label, operator: 'DoesNotExist' }] } : {};

/**
 * Egress only, never Ingress: a policy that names Ingress closes whatever it
 * does not list, and would cut off every application on the namespace.
 *
 * Two shapes. In a guest area the isolation policy already keeps traffic
 * inside the area, so this one only opens the internet, private ranges
 * excepted. Anywhere else the namespace has no other policy, so this one must
 * also keep the cluster's own traffic flowing, and returns null when the rule
 * is open: no policy at all is what open has always meant.
 */
export function buildEgressNetworkPolicy(
  namespace: string,
  policy: EgressPolicy | null,
  options: {
    isolated: boolean;
    internalCidrs: string[];
    exceptions?: string[];
    /** Pods with this label are left out: what is opened here is not for them. */
    notFor?: string;
    /** In an isolated space, the only places outside it that are opened. */
    only?: Array<{ cidr: string; except: string[]; ports: EgressPort[] }>;
  },
): string | null {
  if (!policy && !options.isolated) return null;

  const excepted = (options.exceptions ?? PRIVATE_RANGES)
    .map((r) => '              - ' + r)
    .join('\n');
  const internet = options.isolated
    ? `    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except:
${excepted}`
    : `    - to:
        - ipBlock:
            cidr: 0.0.0.0/0`;

  const rules: string[] = [];
  if (!options.isolated) {
    rules.push(
      `    - to:\n${options.internalCidrs
        .map((cidr) => `        - ipBlock:\n            cidr: ${cidr}`)
        .join('\n')}`,
    );
  }
  if (options.only) {
    for (const { cidr, except, ports } of options.only) {
      const but = except.length
        ? `\n            except:\n${except.map((r) => '              - ' + r).join('\n')}`
        : '';
      rules.push(
        `    - to:\n        - ipBlock:\n            cidr: ${cidr}${but}\n      ports:\n${portLines(ports)}`,
      );
    }
  } else if (!policy) {
    rules.push(`${internet}\n      ports:\n${GUEST_DEFAULT_PORTS}`);
  } else if (policy.ports.length > 0) {
    rules.push(`${internet}\n      ports:\n${portLines(policy.ports)}`);
  }

  return `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: ${EGRESS_POLICY_NAME}
  namespace: ${namespace}
  labels:
    app.kubernetes.io/managed-by: flui
spec:
  podSelector: ${JSON.stringify(allBut(options.notFor))}
  policyTypes:
    - Egress
  egress:${rules.length ? `\n${rules.join('\n')}` : ' []'}
`;
}
