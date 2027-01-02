import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { DNS_PROVIDER_WORDS } from '../../providers/core/known-dns-providers';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { DnsReplicaStatus } from '../enums/dns-replica-status.enum';

export class DnsZoneReplicaResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  dnsZoneId: string;

  @ApiProperty({ type: String, description: DNS_PROVIDER_WORDS })
  dnsProvider: DnsProvider;

  @ApiProperty()
  providerZoneId: string;

  @ApiProperty({ enum: DnsReplicaStatus })
  status: DnsReplicaStatus;

  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true })
  lastReconciledAt: Date | null;

  @ApiPropertyOptional({ nullable: true })
  errorMessage: string | null;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}
