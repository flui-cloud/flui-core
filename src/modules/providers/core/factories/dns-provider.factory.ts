import { Injectable, Inject, Optional, Logger } from '@nestjs/common';
import { DnsProvider } from '../../enums/dns-provider.enum';
import { IDnsProvider } from '../../interfaces/dns-provider.interface';
import { DNS_PROVIDER_REGISTRY, DnsProviderRegistration } from '../tokens';
import { ZoneScopedDnsProvider } from '../zone-scoped-dns-provider';

@Injectable()
export class DnsProviderFactory {
  private readonly logger = new Logger(DnsProviderFactory.name);
  private readonly registry = new Map<DnsProvider, IDnsProvider>();

  constructor(
    @Optional()
    @Inject(DNS_PROVIDER_REGISTRY)
    registrations: DnsProviderRegistration | DnsProviderRegistration[] | null,
  ) {
    let list: DnsProviderRegistration[] = [];
    if (Array.isArray(registrations)) list = registrations;
    else if (registrations) list = [registrations];
    for (const reg of list) {
      this.registry.set(reg.provider, reg.service);
    }
  }

  getDnsProvider(provider: DnsProvider): IDnsProvider | null {
    if (provider === DnsProvider.NONE) {
      return null;
    }
    const service = this.registry.get(provider);
    if (!service) {
      this.logger.warn(
        `Unknown DNS provider: ${provider}. No DNS support available.`,
      );
      return null;
    }
    return service;
  }

  supportsDns(provider: DnsProvider): boolean {
    return provider !== DnsProvider.NONE && this.registry.has(provider);
  }

  getDnsProviderOrFail(provider: DnsProvider): IDnsProvider {
    const dnsProvider = this.getDnsProvider(provider);
    if (!dnsProvider) {
      throw new Error(
        `DNS management is not supported for provider: ${provider}. ` +
          `Supported providers: ${this.getSupportedProviders().join(', ')}`,
      );
    }
    return dnsProvider;
  }

  /**
   * The provider as a Flui zone sees it: names relative to the zone, even when
   * the zone is kept inside a larger one of the provider.
   */
  forZone(zone: {
    dnsProvider: DnsProvider;
    zoneName: string;
    providerZoneName?: string | null;
  }): IDnsProvider | null {
    const provider = this.getDnsProvider(zone.dnsProvider);
    if (!provider || !zone.providerZoneName) return provider;
    return new ZoneScopedDnsProvider(
      provider,
      zone.zoneName,
      zone.providerZoneName,
    );
  }

  forZoneOrFail(zone: {
    dnsProvider: DnsProvider;
    zoneName: string;
    providerZoneName?: string | null;
  }): IDnsProvider {
    this.getDnsProviderOrFail(zone.dnsProvider);
    return this.forZone(zone) as IDnsProvider;
  }

  getSupportedProviders(): DnsProvider[] {
    return Array.from(this.registry.keys());
  }
}
