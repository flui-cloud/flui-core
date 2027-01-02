import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { DNS_PROVIDER_WORDS } from '../../providers/core/known-dns-providers';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import { DnsZoneReplicaResponseDto } from './dns-zone-replica-response.dto';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class DnsZoneResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  providerZoneId: string;

  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER, { screenOnly: true })
  @ApiProperty()
  zoneName: string;

  @ApiProperty({ type: String, description: DNS_PROVIDER_WORDS })
  dnsProvider: DnsProvider;

  @ApiPropertyOptional({ description: 'The DNS of its provider is beta' })
  @Sensitivity(Sensitivity.PUBLIC)
  dnsBeta?: boolean;

  @ApiProperty({
    description:
      'Whether one certificate can cover every name under this domain. When it cannot, each application gets its own.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  wildcardCertificates: boolean;

  @ApiPropertyOptional()
  description: string;

  @ApiProperty({
    description: 'TTL applied to records Flui writes into this zone (seconds).',
  })
  recordTtlSeconds: number;

  @ApiProperty({
    type: [DnsZoneReplicaResponseDto],
    description:
      'Redundancy replicas of this zone on additional DNS providers.',
  })
  replicas: DnsZoneReplicaResponseDto[];

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}
