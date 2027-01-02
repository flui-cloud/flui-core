jest.mock('@kubernetes/client-node', () => ({}));

import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { CertChallenge } from '../enums/cert-challenge.enum';
import { EndpointModeResolverService } from '../services/endpoint-mode-resolver.service';
import { assertWildcardPossible } from './wildcard-possible.util';

const kept = (dnsProvider: string) => ({
  zoneName: 'shop.test',
  dnsProvider: dnsProvider as DnsProvider,
});

describe('certificates checked at the provider of a domain', () => {
  const ask = (provider: string) =>
    new EndpointModeResolverService().resolve({
      cluster: { name: 'eu', subdomain: 'eu' } as unknown as ClusterEntity,
      clusterDnsZone: { dnsZone: kept(provider) } as never,
      requestedCertChallenge: CertChallenge.DNS_01,
      requestedFqdn: 'app.shop.test',
      slug: 'app',
    });

  it('are made where Flui knows how to answer the check', () => {
    expect(ask('hetzner').certChallenge).toBe(CertChallenge.DNS_01);
    expect(() => assertWildcardPossible(true, kept('hetzner'))).not.toThrow();
  });

  it('are refused elsewhere, saying what to use instead', () => {
    expect(() => ask('aws')).toThrow(/Use HTTP-01/);
    expect(() => assertWildcardPossible(true, kept('aws'))).toThrow(
      /a certificate of its own/,
    );
    expect(() => assertWildcardPossible(false, kept('aws'))).not.toThrow();
  });
});
