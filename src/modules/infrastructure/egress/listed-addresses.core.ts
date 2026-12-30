import {
  CLUSTER_RESERVED_CIDRS,
  DEFAULT_MANAGEMENT_POOL,
  parseCidr,
} from '../networking/wireguard-address-pool';
import {
  EgressPolicy,
  EgressPort,
  PRIVATE_RANGES,
  formatEgressPorts,
} from './egress-policy.core';

/** An address, or a range of them, outside the cluster, and the ports that may be reached there. */
export interface ListedAddress {
  address: string;
  ports: EgressPort[];
}

export const MOST_ADDRESSES = 10;
export const MOST_PORTS = 10;

/** Nobody's to reach: this machine, its provider's own service, and what is not one place. */
const NOWHERE = [
  '0.0.0.0/8',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '168.63.129.16/32',
  '224.0.0.0/3',
];

/** Whether `outer` holds the whole of `inner`. Two ranges either nest or have nothing in common. */
export function holds(outer: string, inner: string): boolean {
  const [out, own] = [parseCidr(outer), parseCidr(inner)];
  if (out.prefix > own.prefix) return false;
  const size = 2 ** (32 - out.prefix);
  return own.base >= out.base && own.base < out.base + size;
}

const meet = (a: string, b: string) => holds(a, b) || holds(b, a);

export const asRange = (address: string): string =>
  address.includes('/') ? address : `${address}/32`;

/** The ranges this installation itself lives on, whatever its servers are called. */
export const ownRanges = (
  nodeNetwork?: string | null,
  overlayPool?: string | null,
): string[] =>
  [
    ...CLUSTER_RESERVED_CIDRS,
    nodeNetwork?.trim(),
    overlayPool?.trim() || DEFAULT_MANAGEMENT_POOL,
  ].filter((range): range is string => !!range && isRange(range));

export function isRange(text: string): boolean {
  try {
    parseCidr(text);
    return true;
  } catch {
    return false;
  }
}

/** With no rule on the cluster an instance reaches every port but the one mail servers use. */
const isAllowed = (
  policy: EgressPolicy | null,
  { port, protocol }: EgressPort,
): boolean =>
  policy
    ? policy.ports.some((p) => p.port === port && p.protocol === protocol)
    : port !== 25 || protocol !== 'TCP';

export const isPrivate = (address: string): boolean =>
  PRIVATE_RANGES.some((range) => meet(range, address));

/** Why an address can never be listed, whoever asks. `servers` are those of every cluster. */
export function neverListed(
  { address, ports }: ListedAddress,
  place: { own: string[]; servers: string[]; policy: EgressPolicy | null },
): string | null {
  if (NOWHERE.some((range) => meet(range, address))) {
    return `${address} is not an address of another machine, or is so wide that it takes in some that are not.`;
  }
  if (place.own.some((range) => meet(range, address))) {
    return `${address} is part of the network of a cluster of this Flui installation, or takes it in.`;
  }
  if (place.servers.some((server) => holds(address, asRange(server)))) {
    return `${address} is, or takes in, a server of this Flui installation.`;
  }
  const closed = ports.filter((port) => !isAllowed(place.policy, port));
  if (!closed.length) return null;
  return `${address}: this cluster does not let applications out on ${closed.length > 1 ? 'ports' : 'port'} ${formatEgressPorts(closed)}. ${place.policy ? 'An administrator can open it for the whole cluster.' : 'Send mail through a provider, on 465 or 587.'}`;
}

/**
 * What the rule of the space opens. Worked out each time it is written: a
 * server that came since, or a port the cluster closed, is left out of it.
 */
export function openedBy(
  listed: ListedAddress[],
  place: { closedTo: string[]; policy: EgressPolicy | null },
): Array<{ cidr: string; except: string[]; ports: EgressPort[] }> {
  const closedTo = [...new Set([...NOWHERE, ...place.closedTo])];
  return listed.flatMap(({ address, ports }) => {
    const open = ports.filter((port) => isAllowed(place.policy, port));
    if (!open.length || closedTo.some((range) => holds(range, address))) {
      return [];
    }
    return [
      {
        cidr: address,
        except: closedTo.filter((range) => holds(address, range)),
        ports: open,
      },
    ];
  });
}
