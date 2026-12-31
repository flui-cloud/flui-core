import { WG_DEFAULT_PORT } from './wireguard-config';

const SEEN_AT_MARKER = 'FLUI_SEEN_AT';

/** Asks a server which address Flui comes in from. */
export const SEEN_AT_LINE = `echo "${SEEN_AT_MARKER}=\${SSH_CONNECTION%% *}"`;

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/;

export function isPrivateIpv4(ip: string | null | undefined): boolean {
  const found = IPV4.exec(ip?.trim() ?? '');
  if (!found) return false;
  const [a, b] = [Number(found[1]), Number(found[2])];
  return (
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}

/** A private network, or one of a VPN that numbers its machines as carriers do. */
function notOnTheInternet(ip: string | null | undefined): boolean {
  const [a, b] = (ip?.trim() ?? '').split('.').map(Number);
  return (
    isPrivateIpv4(ip) ||
    (IPV4.test(ip ?? '') && a === 100 && b >= 64 && b <= 127)
  );
}

/**
 * The private address a server without a public one sees Flui on, over the VPN
 * or the network they share. It is not the one Flui is known by, so the server
 * would let nobody in and would dial Flui where nothing answers it.
 */
export function readSeenAt(
  output: string,
  node: { ipAddress?: string | null },
): string | undefined {
  if (!notOnTheInternet(node.ipAddress)) return undefined;
  const line = output
    .split('\n')
    .find((one) => one.trim().startsWith(`${SEEN_AT_MARKER}=`));
  const address = line?.trim().slice(SEEN_AT_MARKER.length + 1);
  return notOnTheInternet(address) ? address : undefined;
}

export function controlSeenAt(
  cluster: { metadata?: unknown } | null | undefined,
): string | undefined {
  const seen = (cluster?.metadata as { controlSeenAt?: string } | null)
    ?.controlSeenAt;
  return notOnTheInternet(seen) ? seen : undefined;
}

/**
 * Where to dial Flui from a server that sees it on a private address. Left as
 * they are with several control nodes: the address is of one of them, and
 * nothing says which.
 */
export function dialedAt<T extends { endpoint: string }>(
  ends: T[],
  seenAt: string | undefined,
): T[] {
  if (!seenAt || ends.length !== 1) return ends;
  const port = ends[0].endpoint.split(':').pop() || WG_DEFAULT_PORT;
  return [{ ...ends[0], endpoint: `${seenAt}:${port}` }];
}
