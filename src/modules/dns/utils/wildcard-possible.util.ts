import { BadRequestException } from '@nestjs/common';
import { makesWildcards } from '../../providers/services/acme-certificate.service';
import { DnsZoneEntity } from '../entities/dns-zone.entity';

type KeptZone = Pick<DnsZoneEntity, 'zoneName' | 'dnsProvider'>;

/** One certificate for a whole domain needs its provider to answer the check. */
export function assertWildcardPossible(
  asked: boolean | undefined,
  zone?: KeptZone | null,
): void {
  if (!asked || !zone || makesWildcards(zone.dnsProvider)) return;
  throw new BadRequestException(
    `Flui cannot make one certificate for every name under ${zone.zoneName} yet, because of where the domain is kept. Turn that option off: each application gets a certificate of its own.`,
  );
}

/** The same check at the provider, asked for a single name or a few. */
export function assertDnsChallengePossible(zone?: KeptZone | null): void {
  if (!zone || makesWildcards(zone.dnsProvider)) return;
  throw new BadRequestException(
    `Flui cannot use the DNS-01 check for ${zone.zoneName} yet, because of where the domain is kept. Use HTTP-01, which needs no key.`,
  );
}
