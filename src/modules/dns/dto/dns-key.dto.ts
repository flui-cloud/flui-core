import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { IsCredentialFields } from '../../management/dto/credential-fields.validator';
import { DnsProvider } from '../../providers/enums/dns-provider.enum';
import type {
  ConnectionGuide,
  FieldFormat,
} from '../../providers/module-host/contract.generated';
import { ObjectStorageKeyFieldDto } from '../../providers/object-storage-keys/object-storage-key.dto';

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

  @ApiPropertyOptional({
    type: Object,
    description: 'The values of the form of any other provider, by key',
  })
  @Sensitivity(Sensitivity.CREDENTIAL)
  @IsOptional()
  @IsCredentialFields()
  fields?: Record<string, string>;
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

export class DnsKeyFieldDto extends ObjectStorageKeyFieldDto {
  @ApiPropertyOptional({
    enum: ['text', 'url', 'multiline', 'json', 'pem'],
    description: 'What the value looks like; only text and url fit on one line',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  format?: FieldFormat;
}

export class DnsKeyStatusDto {
  @ApiProperty({ type: String })
  @Sensitivity(Sensitivity.PUBLIC)
  provider: DnsProvider;

  @ApiPropertyOptional({ description: 'The DNS of this provider is beta' })
  @Sensitivity(Sensitivity.PUBLIC)
  beta?: boolean;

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

  @ApiPropertyOptional({
    description:
      'The key of the account does not open the domains here: nothing works without one made for DNS',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  required?: boolean;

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

export class DnsKeyFormDto {
  @ApiProperty({ type: String })
  @Sensitivity(Sensitivity.PUBLIC)
  provider: DnsProvider;

  @ApiPropertyOptional({ description: 'The DNS of this provider is beta' })
  @Sensitivity(Sensitivity.PUBLIC)
  beta?: boolean;

  @ApiProperty({ example: 'Route 53' })
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiProperty({ type: [DnsKeyFieldDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  fields: DnsKeyFieldDto[];

  @ApiPropertyOptional({
    description:
      'Seconds the provider can take to accept a key just made: connecting waits up to that long.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  settlesInSeconds?: number;

  @ApiPropertyOptional({
    type: Object,
    description: 'The steps to make the key at the provider',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  guide?: ConnectionGuide;
}
