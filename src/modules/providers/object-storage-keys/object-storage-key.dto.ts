import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
} from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import type { ConnectionGuide } from '../module-host/contract.generated';

const KEYS = ['storage', 'account', 'previous', 'own'] as const;

export type DestinationKey = (typeof KEYS)[number];

export class ConnectObjectStorageKeyDto {
  @ApiProperty({ description: 'Access key ID of the key made for storage' })
  @Sensitivity(Sensitivity.CREDENTIAL)
  @IsString()
  @IsNotEmpty()
  accessKey: string;

  @ApiProperty({ description: 'Secret key of the key made for storage' })
  @Sensitivity(Sensitivity.CREDENTIAL)
  @IsString()
  @IsNotEmpty()
  secretKey: string;

  @ApiPropertyOptional({
    description:
      "Where the key is tried out (default: the provider's first region)",
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @Matches(/^[a-z0-9-]{2,20}$/)
  region?: string;

  @ApiPropertyOptional({
    type: Object,
    description: 'The other fields of the form, by key',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsObject()
  settings?: Record<string, string>;
}

export class StorageKeyDestinationDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  name: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  bucket: string;

  @ApiProperty({
    enum: KEYS,
    description:
      'The key this destination holds: the one connected for storage, the account key, a key since replaced, or one its owner gave.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  key: DestinationKey;
}

export class RefusedDestinationDto extends StorageKeyDestinationDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  reason: string;
}

export class DatabaseHoldingOldKeyDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  policyId: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  name: string;

  @ApiProperty({
    description:
      'False when the policy is paused: its database keeps the old key until the policy is resumed',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  enabled: boolean;

  @ApiPropertyOptional()
  @Sensitivity(Sensitivity.PUBLIC)
  nextRunAt?: Date;
}

export class StorageKeyCountsDto {
  @ApiProperty({ description: 'Destinations holding the storage key' })
  @Sensitivity(Sensitivity.PUBLIC)
  storage: number;

  @ApiProperty({ description: 'Destinations holding the account key' })
  @Sensitivity(Sensitivity.PUBLIC)
  account: number;

  @ApiProperty({ description: 'Destinations holding a key since replaced' })
  @Sensitivity(Sensitivity.PUBLIC)
  previous: number;

  @ApiProperty({ description: 'Destinations holding a key their owner gave' })
  @Sensitivity(Sensitivity.PUBLIC)
  own: number;

  @ApiProperty({ description: 'Databases that still keep an older key' })
  @Sensitivity(Sensitivity.PUBLIC)
  databases: number;
}

export class ObjectStorageKeyStatusDto {
  @ApiProperty({ description: 'Whether a key made for storage is connected' })
  @Sensitivity(Sensitivity.PUBLIC)
  connected: boolean;

  @ApiProperty({
    enum: ['storage', 'account'],
    nullable: true,
    description: 'The key new backup destinations get',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  source: 'storage' | 'account' | null;

  @ApiPropertyOptional({
    description: 'Where new backup destinations of this key are made',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  region?: string;

  @ApiPropertyOptional()
  @Sensitivity(Sensitivity.PUBLIC)
  warning?: string;

  @ApiProperty({ type: StorageKeyCountsDto })
  @Sensitivity(Sensitivity.PUBLIC)
  counts: StorageKeyCountsDto;

  @ApiPropertyOptional({
    type: [StorageKeyDestinationDto],
    description: 'Only for somebody who may see the whole installation',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  destinations?: StorageKeyDestinationDto[];

  @ApiPropertyOptional({
    type: [DatabaseHoldingOldKeyDto],
    description:
      'Databases that still keep an older key beside them. Only for somebody who may see the whole installation',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  databases?: DatabaseHoldingOldKeyDto[];
}

export class UpdateKeyDestinationsResultDto {
  @ApiProperty({ type: [StorageKeyDestinationDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  updated: StorageKeyDestinationDto[];

  @ApiProperty({
    type: [RefusedDestinationDto],
    description: 'Left as they were: the storage key cannot write there',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  refused: RefusedDestinationDto[];

  @ApiProperty({
    type: [DatabaseHoldingOldKeyDto],
    description:
      'Databases whose own copy of the key is replaced by their next backup',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  databases: DatabaseHoldingOldKeyDto[];

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  note: string;
}

export class ObjectStorageKeyFieldDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  key: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  label: string;

  @ApiProperty({ description: 'Where it is at the provider; can be empty' })
  @Sensitivity(Sensitivity.PUBLIC)
  hint: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  secret: boolean;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  required: boolean;
}

export class ObjectStorageKeyRegionDto {
  @ApiProperty({ example: 'eu-central-1' })
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty({ example: 'Frankfurt' })
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiPropertyOptional({
    description: 'Published price, before tax',
    example: '0.0245 USD per GB a month',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  price?: string;

  @ApiPropertyOptional({
    description: 'The account has to turn it on before using it',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  optIn?: boolean;
}

export class ObjectStorageKeyFormDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  provider: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiProperty({ type: [ObjectStorageKeyFieldDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  fields: ObjectStorageKeyFieldDto[];

  @ApiProperty({ type: [ObjectStorageKeyRegionDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  regions: ObjectStorageKeyRegionDto[];

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  defaultRegion: string;

  @ApiPropertyOptional({
    description:
      'Seconds the provider can take to accept a key just made. Until then connecting answers with the code STORAGE_KEY_NOT_ACCEPTED_YET: send the same key again.',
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
