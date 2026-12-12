import { FirewallRule } from '../../interfaces/firewall-provider.interface';
import { APP_UDP_PORT_RANGE } from '../../../../common/net/public-udp';

export interface NftRenderOptions {
  supportsSshAllowlist: boolean;
  internalCidrs?: string[];
  /**
   * Ports the operator actually reaches SSH on. Defaults to 22 — rendering the
   * wrong one locks the host out at the next connection: the live session
   * survives on conntrack, the one after it does not.
   */
  sshPorts?: number[];
  /**
   * The Flui WireGuard interface, when the node is on the management overlay.
   *
   * Naming it turns on two things that cannot be expressed as ordinary rules:
   * the ingest ports become reachable over the tunnel and nowhere else, and
   * traffic is refused passage from one peer to another through this host.
   */
  wgInterface?: string;
  /**
   * Ports reachable *only* over `wgInterface`. Meant for the observability
   * ingest, which is plaintext and unauthenticated on the push path: the tunnel
   * is what stands in for the authentication it does not have.
   */
  wgOnlyPorts?: Array<{ port: number; protocol?: 'tcp' | 'udp' }>;
  /** The cluster's pod range; k3s's default when not given. */
  podCidr?: string;
}

export const DEFAULT_INTERNAL_CIDRS = ['10.42.0.0/16', '10.43.0.0/16'];
export const DEFAULT_POD_CIDR = '10.42.0.0/16';

/**
 * The shared storage export (NFS, and rpcbind next to it) runs with
 * no_root_squash for the nodes that mount it. A pod is never one of them: from
 * a worker its traffic would leave masqueraded as the worker's own address,
 * which the export trusts, so it is stopped here before that happens.
 */
const SHARED_STORAGE_PORTS = '{ 111, 2049 }';

const PORT_RE = /^\d{1,5}(-\d{1,5})?$/;
const IPV4_CIDR_RE = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;
const IPV6_CIDR_RE = /^[0-9a-fA-F:]+\/\d{1,3}$/;
const ANYWHERE = new Set(['0.0.0.0/0', '::/0']);

const isUsablePort = (p: number): boolean =>
  Number.isInteger(p) && p > 0 && p < 65536;

const COMMENT_PREFIX = '# flui-rules-b64:';

/** k3s default `--service-node-port-range`; Flui does not override it. */
const NODEPORT_RANGE = '30000-32767';
/**
 * After conntrack (-200), ahead of kube-proxy's DNAT (dstnat, -100). The window
 * between the two is the only place a NodePort is still addressed by its own port.
 */
const PREROUTING_PRIORITY = -150;

export function encodeRulesComment(rules: FirewallRule[]): string {
  const json = JSON.stringify(rules);
  return COMMENT_PREFIX + Buffer.from(json, 'utf-8').toString('base64');
}

export function decodeRulesComment(rulesetText: string): FirewallRule[] | null {
  const line = rulesetText
    .split('\n')
    .find((l) => l.startsWith(COMMENT_PREFIX));
  if (!line) return null;
  try {
    const b64 = line.slice(COMMENT_PREFIX.length).trim();
    const json = Buffer.from(b64, 'base64').toString('utf-8');
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as FirewallRule[]) : null;
  } catch {
    return null;
  }
}

function sanitizeComment(text: string): string {
  return text
    .replaceAll(/["\\\n\r]/g, ' ')
    .slice(0, 120)
    .trim();
}

function classifySources(sourceIps?: string[]): {
  anywhere: boolean;
  v4: string[];
  v6: string[];
} {
  if (!sourceIps || sourceIps.length === 0) {
    return { anywhere: true, v4: [], v6: [] };
  }
  if (sourceIps.some((ip) => ANYWHERE.has(ip))) {
    return { anywhere: true, v4: [], v6: [] };
  }
  const v4 = sourceIps.filter((ip) => IPV4_CIDR_RE.test(ip));
  const v6 = sourceIps.filter((ip) => IPV6_CIDR_RE.test(ip));
  return { anywhere: false, v4, v6 };
}

function renderInboundRule(rule: FirewallRule): string[] {
  const proto = rule.protocol;
  if (proto === 'icmp') {
    return [];
  }
  const port = rule.port?.trim();
  if (!port || !PORT_RE.test(port)) return [];

  if (port === '22') return [];

  const comment = rule.description
    ? ` comment "${sanitizeComment(rule.description)}"`
    : '';
  const { anywhere, v4, v6 } = classifySources(rule.sourceIps);

  if (anywhere) {
    return [`\t\t${proto} dport ${port} accept${comment}`];
  }

  const lines: string[] = [];
  if (v4.length > 0) {
    lines.push(
      `\t\tip saddr { ${v4.join(', ')} } ${proto} dport ${port} accept${comment}`,
    );
  }
  if (v6.length > 0) {
    lines.push(
      `\t\tip6 saddr { ${v6.join(', ')} } ${proto} dport ${port} accept${comment}`,
    );
  }
  return lines;
}

/**
 * Marks the rule that says a workload is reached through the control: while it
 * is present the host lets SSH in over the Flui network and from the control's
 * address only, instead of from anywhere.
 */
export const SSH_VIA_CONTROL_RULE = 'flui:xprovider:ssh-via-control';

/** Says, in the live ruleset, that SSH answers only the control and the Flui network. */
export const SSH_FROM_CONTROL_COMMENT = 'ssh from the control';

function sshThroughControl(
  ports: number[],
  sources: string[],
  wgIface: string | undefined,
): string[] {
  const { v4, v6 } = classifySources(sources);
  return ports.flatMap((p) => [
    ...(wgIface
      ? [
          `\t\tiifname "${wgIface}" tcp dport ${p} accept comment "ssh over the Flui network"`,
        ]
      : []),
    ...(v4.length
      ? [
          `\t\tip saddr { ${v4.join(', ')} } tcp dport ${p} accept comment "${SSH_FROM_CONTROL_COMMENT}"`,
        ]
      : []),
    ...(v6.length
      ? [
          `\t\tip6 saddr { ${v6.join(', ')} } tcp dport ${p} accept comment "${SSH_FROM_CONTROL_COMMENT}"`,
        ]
      : []),
  ]);
}

export function renderFluiNftRuleset(
  rules: FirewallRule[],
  options: NftRenderOptions,
): string {
  const internal = options.internalCidrs?.length
    ? options.internalCidrs
    : DEFAULT_INTERNAL_CIDRS;
  const internalV4 = internal.filter((c) => IPV4_CIDR_RE.test(c));
  const internalV6 = internal.filter((c) => IPV6_CIDR_RE.test(c));

  const inbound = rules
    .filter((r) => r.direction === 'in')
    .flatMap((r) =>
      options.supportsSshAllowlist
        ? renderInboundRuleHonouringSsh(r)
        : renderInboundRule(r),
    );

  // An application's UDP port is published on the node and DNATed to its pod
  // in prerouting, so it never reaches `input`: without this it would be public
  // with no rule at all, and the cluster firewall would no longer be the one
  // place that opens a port.
  const appUdpLines = [
    ...rules
      .filter((r) => r.direction === 'in' && r.protocol === 'udp')
      .flatMap(renderInboundRule),
    `\t\tudp dport ${APP_UDP_PORT_RANGE} drop comment "application UDP ports open only through the cluster firewall"`,
  ];

  const podCidr = IPV4_CIDR_RE.test(options.podCidr ?? '')
    ? (options.podCidr as string)
    : DEFAULT_POD_CIDR;
  const podStorageLine =
    `\t\tip saddr ${podCidr} meta l4proto { tcp, udp } th dport ${SHARED_STORAGE_PORTS} drop` +
    ` comment "pods never reach the shared storage export"`;

  const internalLines: string[] = [];
  for (const cidr of internalV4) {
    internalLines.push(`\t\tip saddr ${cidr} accept`);
  }
  for (const cidr of internalV6) {
    internalLines.push(`\t\tip6 saddr ${cidr} accept`);
  }

  const wgIface = options.wgInterface?.trim();
  // Same lines in `input` and `prerouting`: a NodePort never reaches `input`
  // (kube-proxy DNATs it first), while a port served by a host process never
  // reaches `prerouting`'s drop. Emitting both costs nothing and means the
  // caller does not have to know which kind a port is.
  const wgOnlyLines = wgIface
    ? (options.wgOnlyPorts ?? [])
        .filter((p) => isUsablePort(p.port))
        .map(
          (p) =>
            `\t\tiifname "${wgIface}" ${p.protocol ?? 'tcp'} dport ${p.port} accept` +
            ` comment "reachable over the Flui overlay only"`,
        )
    : [];

  const sshPorts = [...new Set((options.sshPorts ?? []).filter(isUsablePort))];
  if (!sshPorts.length) sshPorts.push(22);
  const viaControl = rules.find(
    (r) => r.direction === 'in' && r.description === SSH_VIA_CONTROL_RULE,
  );
  const sshLines = viaControl
    ? sshThroughControl(sshPorts, viaControl.sourceIps ?? [], wgIface)
    : sshPorts.map(
        (p) => `\t\ttcp dport ${p} accept comment "ssh anti-lockout"`,
      );

  const body = [
    '#!/usr/sbin/nft -f',
    '# Flui-managed host firewall — DO NOT EDIT (reconciled by Flui over SSH).',
    encodeRulesComment(rules),
    '',
    'table inet flui',
    'delete table inet flui',
    '',
    'table inet flui {',
    '\tchain input {',
    '\t\ttype filter hook input priority 0; policy drop;',
    '',
    '\t\tiif "lo" accept',
    '\t\tct state established,related accept',
    '\t\tct state invalid drop',
    '',
    '\t\t# Anti-lockout: SSH stays reachable (no out-of-band recovery on a host firewall).',
    ...sshLines,
    '',
    '\t\t# Liveness: ICMP / ICMPv6 (ping, path-MTU discovery).',
    '\t\tip protocol icmp accept',
    '\t\tip6 nexthdr ipv6-icmp accept',
    '',
    podStorageLine,
    '',
    '\t\t# Intra-cluster k3s traffic — never fence the node off from its own CNI.',
    '\t\t# Source-scoped on purpose: kubelet (10250) and the flannel VXLAN overlay',
    '\t\t# (8472/udp) are never opened to the internet. A peer reachable only over',
    '\t\t# a public IP must be joined with that address in internalCidrs as a /32.',
    ...internalLines,
    '',
    ...(wgOnlyLines.length
      ? [
          '',
          '\t\t# Ports that exist only on the Flui management overlay.',
          ...wgOnlyLines,
        ]
      : []),
    '',
    '\t\t# Reconciled public ingress rules:',
    ...(inbound.length ? inbound : ['\t\t# (none)']),
    '\t}',
    '',
    '\tchain prerouting {',
    '\t\t# NodePort traffic never reaches `input`, so the default-drop above does not',
    '\t\t# cover it: kube-proxy DNATs the packet in prerouting (dstnat, priority -100),',
    '\t\t# after which it is destined for a pod and gets forwarded, not delivered locally.',
    '\t\t# Filtering therefore happens here at priority -150 — after conntrack, ahead of',
    '\t\t# the DNAT, while the original NodePort is still the destination port. Matching',
    '\t\t# in `forward` would not work: by then the port has been rewritten to the pod one.',
    `\t\ttype filter hook prerouting priority ${PREROUTING_PRIORITY}; policy accept;`,
    '',
    '\t\t# Node-local clients reach services over loopback (Vector ships to the Loki',
    '\t\t# NodePort on localhost); loopback packets do traverse prerouting, so without',
    '\t\t# this the drop below would silently cut log shipping.',
    '\t\tiif "lo" accept',
    '\t\tct state established,related accept',
    ...internalLines,
    // Before the drop below, or the exception never applies: this chain is
    // first-match, and the NodePort range swallows the ingest ports.
    ...(wgOnlyLines.length ? ['', ...wgOnlyLines] : []),
    '',
    `\t\ttcp dport ${NODEPORT_RANGE} drop comment "NodePort services are cluster-internal, never public"`,
    '',
    ...appUdpLines,
    '\t}',
    '',
    '\tchain forward {',
    '\t\t# k3s relies on forwarding (pod/service routing); never default-drop here.',
    '\t\ttype filter hook forward priority 0; policy accept;',
    podStorageLine,
    ...(wgIface
      ? [
          '',
          '\t\t# Pod traffic arrives at the VXLAN MTU and leaves the tunnel at a smaller one.',
          `\t\toifname "${wgIface}" tcp flags syn tcp option maxseg size set rt mtu comment "clamp to the overlay MTU"`,
          '',
          '\t\t# No transit between overlay peers. The control cluster holds a route to',
          '\t\t# every peer, so without this it would quietly become the router between',
          '\t\t# clusters that are meant to be isolated from one another. Expressed as a',
          '\t\t# targeted drop and not a policy change, because k3s needs the rest of',
          '\t\t# this chain to keep forwarding.',
          `\t\tiifname "${wgIface}" oifname "${wgIface}" drop comment "no peer-to-peer transit"`,
        ]
      : []),
    '\t}',
    '',
    '\tchain output {',
    '\t\ttype filter hook output priority 0; policy accept;',
    '\t}',
    '}',
    '',
  ];

  return body.join('\n');
}

function renderInboundRuleHonouringSsh(rule: FirewallRule): string[] {
  const proto = rule.protocol;
  if (proto === 'icmp') return [];
  const port = rule.port?.trim();
  if (!port || !PORT_RE.test(port)) return [];
  const comment = rule.description
    ? ` comment "${sanitizeComment(rule.description)}"`
    : '';
  const { anywhere, v4, v6 } = classifySources(rule.sourceIps);
  if (anywhere) return [`\t\t${proto} dport ${port} accept${comment}`];
  const lines: string[] = [];
  if (v4.length > 0)
    lines.push(
      `\t\tip saddr { ${v4.join(', ')} } ${proto} dport ${port} accept${comment}`,
    );
  if (v6.length > 0)
    lines.push(
      `\t\tip6 saddr { ${v6.join(', ')} } ${proto} dport ${port} accept${comment}`,
    );
  return lines;
}
