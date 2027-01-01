import { isIP } from 'node:net';
import {
  CLUSTER_RESERVED_CIDRS,
  cidrContains,
} from '../../networking/wireguard-address-pool';

/**
 * Who answers when the servers of a cluster and its applications look up a
 * name: addresses somebody chose, or the ones each server's provider hands it.
 */
export type NameServersChoice =
  | { source: 'addresses'; servers: string[] }
  | { source: 'provider' };

/** How many a server asks: the system's own limit, and what an application gets. */
export const MOST_NAME_SERVERS = 3;

export interface ReadyChoice {
  id: string;
  label: string;
  servers: string[];
}

/** Quad9 is its unfiltered address: the other one refuses names it holds for dangerous. */
export const READY_NAME_SERVERS: ReadyChoice[] = [
  {
    id: 'quad9-cloudflare',
    label: 'Quad9 and Cloudflare',
    servers: ['9.9.9.10', '1.1.1.1'],
  },
  {
    id: 'cloudflare-google',
    label: 'Cloudflare and Google',
    servers: ['1.1.1.1', '8.8.8.8'],
  },
];

export const PROVIDER_NAME_SERVERS = 'provider';

export const DEFAULT_NAME_SERVERS = {
  source: 'addresses',
  servers: READY_NAME_SERVERS[0].servers,
} satisfies NameServersChoice;

/** What every cluster got before there was a choice to record. */
export const EARLIER_NAME_SERVERS: NameServersChoice = {
  source: 'addresses',
  servers: READY_NAME_SERVERS[1].servers,
};

interface PublicNameServer {
  name: string;
  ipv6: string;
}

/** Open to everybody, with the IPv6 address the same service answers at. */
export const PUBLIC_NAME_SERVERS: Record<string, PublicNameServer> = {
  '9.9.9.10': { name: 'Quad9', ipv6: '2620:fe::10' },
  '149.112.112.10': { name: 'Quad9', ipv6: '2620:fe::fe:10' },
  '9.9.9.9': { name: 'Quad9, filtered', ipv6: '2620:fe::fe' },
  '149.112.112.112': { name: 'Quad9, filtered', ipv6: '2620:fe::9' },
  '1.1.1.1': { name: 'Cloudflare', ipv6: '2606:4700:4700::1111' },
  '1.0.0.1': { name: 'Cloudflare', ipv6: '2606:4700:4700::1001' },
  '8.8.8.8': { name: 'Google', ipv6: '2001:4860:4860::8888' },
  '8.8.4.4': { name: 'Google', ipv6: '2001:4860:4860::8844' },
};

export function nameOfServer(address: string): string | null {
  const own = PUBLIC_NAME_SERVERS[address];
  if (own) return own.name;
  const twin = Object.values(PUBLIC_NAME_SERVERS).find(
    (one) => one.ipv6 === address,
  );
  return twin?.name ?? null;
}

/** Why an address cannot be one, in words for who wrote it; null when it can. */
export function wrongNameServer(address: string): string | null {
  if (isIP(address) === 6) {
    return `${address} is an IPv6 address. Write the IPv4 one: applications ask over IPv4, and Flui adds IPv6 by itself where a server has it.`;
  }
  if (isIP(address) !== 4) {
    return `"${address}" is not an IP address, for example 9.9.9.10.`;
  }
  const first = Number(address.split('.')[0]);
  if (address.startsWith('169.254.')) {
    return `${address} only answers the server itself: applications on it cannot reach it.`;
  }
  if (first === 0 || first === 127 || first >= 224) {
    return `${address} is not the address of another machine.`;
  }
  if (insideTheCluster(address)) {
    return `${address} belongs to the cluster's own network: its DNS would ask itself, and no name would be found.`;
  }
  return null;
}

const insideTheCluster = (address: string): boolean =>
  CLUSTER_RESERVED_CIDRS.some((range) => cidrContains(range, address));

/**
 * Why one of them cannot serve this cluster: a server that looks names up on
 * itself needs the cluster running to start the cluster.
 */
export function onItsOwnServers(
  choice: NameServersChoice,
  servers: readonly {
    serverName: string;
    ipAddress?: string;
    privateIp?: string;
  }[],
): string | null {
  if (choice.source === 'provider') return null;
  for (const address of choice.servers) {
    const own = servers.find(
      (one) => one.ipAddress === address || one.privateIp === address,
    );
    if (own) {
      return `${address} is ${own.serverName}, a server of this cluster: after a stop, the cluster would need its own answer to start. Use one outside it.`;
    }
  }
  return null;
}

/** Why a choice cannot be made; null when it can. */
export function wrongChoice(
  choice: NameServersChoice,
  provider?: string,
): string | null {
  if (choice.source === 'provider') {
    return provider === 'google'
      ? "On Google Cloud the provider's name server only answers the server itself, so applications could not use it. Choose others."
      : null;
  }
  if (!choice.servers.length) {
    return 'At least one name server is needed: without one, no name can be looked up.';
  }
  if (new Set(choice.servers).size !== choice.servers.length) {
    return 'The same name server is written twice.';
  }
  if (choice.servers.length > MOST_NAME_SERVERS) {
    return `At most ${MOST_NAME_SERVERS} name servers: a server never asks a fourth.`;
  }
  return (
    choice.servers.map(wrongNameServer).find((said) => said !== null) ?? null
  );
}

/** Reads what somebody typed: a ready choice, `provider`, or addresses. */
export function parseNameServers(text: string): NameServersChoice {
  const said = text.trim();
  if (said === PROVIDER_NAME_SERVERS) return { source: 'provider' };
  const ready = READY_NAME_SERVERS.find((one) => one.id === said);
  return {
    source: 'addresses',
    servers: ready?.servers ?? said.split(/[\s,]+/).filter(Boolean),
  };
}

export function readyChoiceOf(choice: NameServersChoice): ReadyChoice | null {
  if (choice.source === 'provider') return null;
  return (
    READY_NAME_SERVERS.find((one) =>
      sameServers(one.servers, choice.servers),
    ) ?? null
  );
}

const sameServers = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((one, i) => one === b[i]);

export function sameChoice(a: NameServersChoice, b: NameServersChoice) {
  if (a.source === 'provider' || b.source === 'provider') {
    return a.source === b.source;
  }
  return sameServers(a.servers, b.servers);
}

export function describeNameServers(choice: NameServersChoice): string {
  if (choice.source === 'provider') return "the provider's own";
  return choice.servers
    .map((address) => {
      const name = nameOfServer(address);
      return name ? `${address} (${name})` : address;
    })
    .join(', ');
}

/** What is recorded for a cluster; null on one older than the choice, until its servers say. */
export function recordedNameServers(
  metadata: Record<string, unknown> | null | undefined,
): NameServersChoice | null {
  const kept = metadata?.nameServers as
    | { source?: unknown; servers?: unknown }
    | undefined;
  if (kept?.source === 'provider') return { source: 'provider' };
  if (kept?.source !== 'addresses' || !Array.isArray(kept.servers)) return null;
  const servers = kept.servers.filter(
    (one): one is string => typeof one === 'string',
  );
  return servers.length ? { source: 'addresses', servers } : null;
}

/** What a server joining this cluster gets, so that it asks the same ones as the others. */
export function nameServersOf(
  metadata: Record<string, unknown> | null | undefined,
): NameServersChoice {
  return recordedNameServers(metadata) ?? EARLIER_NAME_SERVERS;
}

/** What the setup of a server reads. */
export function nameServersEnv(choice: NameServersChoice): {
  PIN_HOST_DNS: string;
  HOST_DNS_SERVERS: string;
} {
  return choice.source === 'provider'
    ? { PIN_HOST_DNS: 'false', HOST_DNS_SERVERS: '' }
    : { PIN_HOST_DNS: 'true', HOST_DNS_SERVERS: choice.servers.join(' ') };
}

/**
 * Whether a name published a moment ago may look missing for a while. The large
 * public services are asked first hand; a company's or a provider's may keep
 * the answer "there is none" for as long as the name's zone allows, often an
 * hour, and a certificate waits for it.
 */
export function slowForNewNames(choice: NameServersChoice): boolean {
  return (
    choice.source === 'provider' ||
    choice.servers.some((address) => !PUBLIC_NAME_SERVERS[address])
  );
}

export const SLOW_FOR_NEW_NAMES =
  'Certificates for new addresses can take longer, up to about an hour: these servers may remember for a while that a name does not exist yet.';

/** The ones certificates are checked through; null when they follow the server's own. */
export function certificateNameServers(
  choice: NameServersChoice,
): string | null {
  return choice.source === 'provider'
    ? null
    : choice.servers.map((address) => `${address}:53`).join(',');
}
