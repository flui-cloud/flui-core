import { blockedReason } from '../../../common/net/egress-guard';

/**
 * Centralized nip.io hostname builders. Keep these in sync between bootstrap
 * (system services) and user-facing endpoints so cluster-wide hostname
 * conventions stay coherent.
 *
 * The IP is encoded with dashes (`162-55-56-10.nip.io`) rather than dots so
 * that any token between the service prefix and the IP cannot collide with
 * nip.io's greedy IPv4 extraction across labels (which historically caused
 * `app.royal-gecko-72.162.55.56.10.nip.io` to resolve to `72.162.55.56`).
 */

function encodeNipIp(masterIp: string): string {
  return masterIp.replaceAll('.', '-');
}

export function buildSystemNipHostname(
  service: 'auth' | 'app' | 'grafana' | 'api',
  masterIp: string,
  token?: string | null,
): string {
  const ip = encodeNipIp(masterIp);
  if (token) {
    return `${service}.${token}.${ip}.nip.io`;
  }
  return `${service}.${ip}.nip.io`;
}

export function buildAppNipHostname(slug: string, masterIp: string): string {
  return `${slug}.${encodeNipIp(masterIp)}.nip.io`;
}

const NIP_ADDRESS = /(?:^|[.-])(\d{1,3}(?:-\d{1,3}){3})\.nip\.io$/;

/**
 * Whether a test address leads to a private network. No certificate authority
 * can reach it to check the name, so none can be asked for a certificate.
 */
export function leadsToPrivateNetwork(fqdn: string): boolean {
  const address = NIP_ADDRESS.exec(fqdn)?.[1].replaceAll('-', '.');
  return !!address && blockedReason(address) !== null;
}
