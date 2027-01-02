import { IsOptional, IsString } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  DNS_PROVIDER_WORDS,
  IsDnsProvider,
} from '../../providers/core/known-dns-providers';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';

export class CreateDnsZoneDto {
  @ApiPropertyOptional({
    description: 'Zone ID in the DNS provider (if already known)',
  })
  @IsOptional()
  @IsString()
  providerZoneId?: string;

  @ApiProperty({
    example: 'flui.cloud',
    description: 'Root domain name of the zone',
  })
  @IsString()
  zoneName: string;

  @ApiProperty({ type: String, description: DNS_PROVIDER_WORDS })
  @IsDnsProvider()
  dnsProvider: DnsProvider;

  @ApiPropertyOptional({ description: 'Optional human-readable description' })
  @IsOptional()
  @IsString()
  description?: string;
}
