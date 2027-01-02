import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import { IsDnsProvider } from '../../providers/core/known-dns-providers';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';

export class RegisterDnsReplicaDto {
  @ApiProperty({
    type: String,
    description:
      'The provider that will host this redundancy replica of the zone. Must differ from the primary provider.',
  })
  @IsDnsProvider()
  dnsProvider: DnsProvider;

  @ApiPropertyOptional({
    description:
      'Provider zone identifier (Hetzner: its number; any other: the zone name). Omit to look it up by zone name in the provider account.',
  })
  @IsOptional()
  @IsString()
  providerZoneId?: string;
}
