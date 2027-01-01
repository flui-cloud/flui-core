import { Injectable } from '@nestjs/common';
import { Resolver } from 'node:dns/promises';
import { DnsProviderFactory } from 'src/modules/providers/core/factories/dns-provider.factory';
import { DEFAULT_NAME_SERVERS } from 'src/modules/infrastructure/clusters/utils/name-servers.core';
import { DnsProvider } from 'src/modules/providers/enums/dns-provider.enum';
import {
  DnsRecordType,
  IDnsProvider,
} from 'src/modules/providers/interfaces/dns-provider.interface';
import {
  DomainDnsProvider,
  DomainInstall,
  DomainNames,
  domainHosts,
  domainProposals,
  recordNames,
} from '../lib/domain-install';

export class DomainRefusal extends Error {
  constructor(
    message: string,
    readonly proposals: string[] = [],
  ) {
    super(message);
  }
}

interface FoundZone {
  dnsProvider: DomainDnsProvider;
  providerZone: string;
  zoneId: string;
}

const PUBLIC_RESOLVERS = [...DEFAULT_NAME_SERVERS.servers];

@Injectable()
export class CliDomainInstallService {
  constructor(private readonly dnsProviders: DnsProviderFactory) {}

  /**
   * Everything checked before a server is bought: the zone holding the domain,
   * that its records can be read, and three free names under the domain.
   */
  async prepare(opts: {
    domain: string;
    names: DomainNames;
    dnsProviders: DomainDnsProvider[];
    envName?: string;
  }): Promise<DomainInstall> {
    const hosts = domainHosts(opts.domain, opts.names);
    const zone = await this.findZone(opts.domain, opts.dnsProviders);
    const install: DomainInstall = {
      domain: opts.domain,
      dnsProvider: zone.dnsProvider,
      providerZone: zone.providerZone,
      hosts,
    };
    const records = await this.providerRecords(zone);
    const taken = this.takenReason(install, records);
    if (taken) {
      throw new DomainRefusal(
        taken,
        this.freeProposals(zone, records, opts.envName),
      );
    }
    return install;
  }

  async writeRecords(install: DomainInstall, ip: string): Promise<void> {
    const provider = this.provider(install.dnsProvider);
    const zone = await provider.getZoneByName(install.providerZone);
    if (!zone) {
      throw new Error(`The zone ${install.providerZone} is no longer there.`);
    }
    for (const name of recordNames(install)) {
      await provider.setRecordValues({
        zoneId: zone.zoneId,
        type: DnsRecordType.A,
        name,
        values: [ip],
        ttl: 300,
      });
    }
  }

  /** Removes the platform names this installation wrote, and only while they still point at it. */
  async removeRecords(install: DomainInstall, ip: string): Promise<string[]> {
    const provider = this.provider(install.dnsProvider);
    const zone = await provider.getZoneByName(install.providerZone);
    if (!zone) return [];
    const names = new Set(recordNames(install));
    const ours = (await provider.listRecords(zone.zoneId)).filter(
      (r) => r.type === DnsRecordType.A && names.has(r.name) && r.value === ip,
    );
    for (const record of ours) {
      await provider.deleteRecord(zone.zoneId, record.recordId);
    }
    return ours.map((r) => `${r.name}.${install.providerZone}`);
  }

  /** Resolves when public resolvers answer every name with the address. */
  async waitForPublicDns(
    install: DomainInstall,
    ip: string,
    timeoutMs: number,
    intervalMs = 10_000,
  ): Promise<void> {
    const resolver = new Resolver({ timeout: 5000, tries: 1 });
    resolver.setServers(PUBLIC_RESOLVERS);
    const names = [install.hosts.web, install.hosts.api, install.hosts.auth];
    const deadline = Date.now() + timeoutMs;
    let pending = names;
    while (Date.now() < deadline) {
      const answers = await Promise.all(
        pending.map((n) =>
          resolver.resolve4(n).then(
            (a) => a.includes(ip),
            () => false,
          ),
        ),
      );
      pending = pending.filter((_, i) => !answers[i]);
      if (pending.length === 0) return;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(
      `${pending.join(', ')} did not resolve to ${ip} on public DNS within ${Math.round(timeoutMs / 60000)} minutes.`,
    );
  }

  private provider(name: DomainDnsProvider): IDnsProvider {
    return this.dnsProviders.getDnsProviderOrFail(name as DnsProvider);
  }

  private async findZone(
    domain: string,
    dnsProviders: DomainDnsProvider[],
  ): Promise<FoundZone> {
    if (dnsProviders.length === 0) {
      throw new DomainRefusal(
        `No DNS provider is connected in this profile. Flui manages domains hosted at Hetzner or Scaleway: connect the one that hosts ${domain} with "flui config set hetzner" or "flui config set scaleway".`,
      );
    }
    const labels = domain.split('.');
    const errors: string[] = [];
    for (let i = 0; i < labels.length - 1; i++) {
      const candidate = labels.slice(i).join('.');
      for (const dnsProvider of dnsProviders) {
        try {
          const zone =
            await this.provider(dnsProvider).getZoneByName(candidate);
          if (zone) {
            return {
              dnsProvider,
              providerZone: candidate,
              zoneId: zone.zoneId,
            };
          }
        } catch (error) {
          errors.push(`${dnsProvider}: ${(error as Error).message}`);
        }
      }
    }
    const tried = dnsProviders.join(' and ');
    throw new DomainRefusal(
      `No zone holding ${domain} was found at ${tried}.` +
        (errors.length ? ` Errors: ${[...new Set(errors)].join('; ')}.` : '') +
        ' Flui manages domains hosted at Hetzner or Scaleway; for a domain hosted elsewhere, install without --domain and switch to the domain from the dashboard afterwards.',
    );
  }

  private async providerRecords(zone: FoundZone): Promise<string[]> {
    try {
      const records = await this.provider(zone.dnsProvider).listRecords(
        zone.zoneId,
      );
      return records.map((r) => r.name.toLowerCase());
    } catch (error) {
      throw new DomainRefusal(
        `Flui cannot read the records of ${zone.providerZone} at ${zone.dnsProvider}: ${(error as Error).message}. Check that the credential can manage DNS.`,
      );
    }
  }

  private takenReason(
    install: DomainInstall,
    records: string[],
  ): string | null {
    const names = new Set(recordNames(install));
    const clash = records.filter((r) => names.has(r));
    if (clash.length > 0) {
      const fqdns = clash.map((r) => `${r}.${install.providerZone}`);
      return `${fqdns.join(', ')} already ${clash.length > 1 ? 'exist' : 'exists'} in ${install.providerZone}.`;
    }
    if (install.domain === install.providerZone) return null;
    const sub = install.domain.slice(
      0,
      install.domain.length - install.providerZone.length - 1,
    );
    if (records.some((r) => r.endsWith(`.${sub}`))) {
      return `${install.domain} already has records under it, most likely another installation.`;
    }
    return null;
  }

  private freeProposals(
    zone: FoundZone,
    records: string[],
    envName?: string,
  ): string[] {
    return domainProposals(zone.providerZone, envName).filter((domain) => {
      const sub = domain.slice(0, domain.length - zone.providerZone.length - 1);
      return !records.some((r) => r === sub || r.endsWith(`.${sub}`));
    });
  }
}
