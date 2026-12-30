import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';

export class ConnectDnsKeyDto {
  @ApiPropertyOptional({
    description: 'Hetzner: an API token with read and write access',
  })
  @Sensitivity(Sensitivity.CREDENTIAL)
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  apiKey?: string;

  @ApiPropertyOptional({ description: 'Scaleway: the access key ID' })
  @Sensitivity(Sensitivity.CREDENTIAL)
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  accessKey?: string;

  @ApiPropertyOptional({ description: 'Scaleway: the secret key' })
  @Sensitivity(Sensitivity.CREDENTIAL)
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  secretKey?: string;
}

export class DnsKeyClusterDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  name: string;

  @ApiProperty({
    enum: ['updated', 'not_used', 'failed'],
    description:
      'Whether the copy this cluster keeps was renewed; not_used when it keeps none',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  state: 'updated' | 'not_used' | 'failed';

  @ApiPropertyOptional()
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  error?: string;
}

export class DnsKeyStatusDto {
  @ApiProperty({ enum: DnsProvider })
  @Sensitivity(Sensitivity.PUBLIC)
  provider: DnsProvider;

  @ApiProperty({ description: 'Whether a key made for DNS is connected' })
  @Sensitivity(Sensitivity.PUBLIC)
  connected: boolean;

  @ApiProperty({
    enum: ['dns', 'account'],
    nullable: true,
    description: 'The key DNS records and certificates use',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  source: 'dns' | 'account' | null;

  @ApiPropertyOptional()
  @Sensitivity(Sensitivity.PUBLIC)
  warning?: string;

  @ApiProperty({
    description:
      'Clusters whose copy of the key could not be renewed yet. Flui tries again every few minutes.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  staleClusters: number;

  @ApiPropertyOptional({
    type: [DnsKeyClusterDto],
    description:
      'After a change, every cluster that serves the zones; otherwise the ones still to renew. Only for somebody who may see the whole installation',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  clusters?: DnsKeyClusterDto[];
}

export class DnsKeyChangeDto extends DnsKeyStatusDto {
  @ApiPropertyOptional()
  @Sensitivity(Sensitivity.PUBLIC)
  note?: string;
}
