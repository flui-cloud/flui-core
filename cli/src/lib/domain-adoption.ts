import { ApiClient } from './api-client';
import { DnsClient } from './dns-client';
import { DomainInstall } from './domain-install';

/**
 * Hands the domain to the installation: its zone is registered and assigned to
 * the control cluster, so applications are published under it with their
 * wildcard certificate, the same as `flui dns zone assign`.
 */
export async function adoptDomain(opts: {
  apiBaseUrl: string;
  apiKey: string;
  clusterId: string;
  install: DomainInstall;
  acmeEmail?: string;
  acmeStaging?: boolean;
}): Promise<void> {
  const dns = new DnsClient(
    new ApiClient({
      baseUrl: `${opts.apiBaseUrl}/api/v1`,
      apiKey: opts.apiKey,
    }),
  );
  const { domain, dnsProvider } = opts.install;
  const zone =
    (await dns.listZones()).find(
      (z) => z.zoneName === domain && z.dnsProvider === dnsProvider,
    ) ?? (await dns.registerZone({ zoneName: domain, dnsProvider }));
  const assigned = await dns.listAssignments(opts.clusterId);
  if (assigned.some((a) => a.dnsZoneId === zone.id)) return;
  await dns.assignZone(opts.clusterId, {
    dnsZoneId: zone.id,
    acmeEmail: opts.acmeEmail,
    certificateProvider: opts.acmeStaging ? 'lets_encrypt_staging' : undefined,
    wildcardCertificate: true,
  });
}
