import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsString,
  IsOptional,
  IsDate,
  IsIn,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CredentialPurpose } from '../enums/credential-purpose.enum';

/** A DNS key has a route of its own, which checks the zones it sees. */
const SAVED_DIRECTLY = Object.values(CredentialPurpose).filter(
  (purpose) => purpose !== CredentialPurpose.DNS,
);

export class CreateApiTokenDto {
  @ApiProperty({
    description: 'API provider name',
    example: 'Hetzner',
  })
  @IsNotEmpty()
  @IsString()
  provider: string;

  @ApiProperty({
    description: 'API token from the provider',
    example: 'hcloud_1a2b3c4d5e6f7g8h9i0j',
  })
  @IsNotEmpty()
  @IsString()
  token: string;

  @ApiProperty({
    description: 'Label for this API token',
    example: 'Production Hetzner Account',
  })
  @IsNotEmpty()
  @IsString()
  label: string;

  @ApiPropertyOptional({
    description: 'Notes about this API token',
    example: 'Used for infrastructure in EU region',
  })
  @IsOptional()
  @IsString()
  notes?: string;

  @ApiPropertyOptional({
    description: 'Optional expiry date of the key, if set by the user',
    example: '2027-03-14T00:00:00.000Z',
  })
  @IsOptional()
  @IsDate()
  @Type(() => Date)
  expiresAt?: Date;

  @ApiPropertyOptional({
    description: 'What the credential is used for',
    enum: SAVED_DIRECTLY,
    default: CredentialPurpose.COMPUTE,
  })
  @IsOptional()
  @IsIn(SAVED_DIRECTLY)
  purpose?: CredentialPurpose;
}
