import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export type SandboxSettingSource = 'set' | 'environment';

/** The three settings as they apply now, and where each value comes from. */
export class SandboxSettingsDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'The demo is switched on in the environment.' })
  enabled: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'Guests may take an area with their first deploy.',
  })
  acceptingClaims: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: ['set', 'environment'] })
  acceptingClaimsSource: SandboxSettingSource;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  clusterId: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  clusterName: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    type: String,
    description:
      "The cluster's state, null when no cluster has that id. Guests get an area only while it is ready.",
  })
  clusterStatus: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: ['set', 'environment'] })
  clusterSource: SandboxSettingSource;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Areas held at once. Zero sends every newcomer to the waiting list.',
  })
  maxSlots: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: ['set', 'environment'] })
  maxSlotsSource: SandboxSettingSource;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    type: Number,
    description:
      'How many areas the memory really in use leaves room for, the held ones included. The lower of this and `maxSlots` holds. Null while the cluster cannot be read.',
  })
  slotsInMemory: number | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'Areas guests hold now, on any cluster.' })
  claimedAreas: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    type: String,
    description:
      'Where people ask for a trial. A guest who tries to deploy in a paused demo without an invitation is sent there.',
  })
  trialRequestUrl: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: ['set', 'environment'] })
  trialRequestUrlSource: SandboxSettingSource;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'A token opens trial requests to a service of yours. The token itself is never shown: only its fingerprint is kept.',
  })
  trialRequestToken: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: ['set', 'environment'] })
  trialRequestTokenSource: SandboxSettingSource;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  updatedAt: string | null;
}

/** Null puts a setting back on the environment's value. */
export class UpdateSandboxSettingsDto {
  @ApiPropertyOptional({ nullable: true, type: Boolean })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsBoolean()
  acceptingClaims?: boolean | null;

  @ApiPropertyOptional({ nullable: true, type: Number, minimum: 0 })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(0)
  @Max(10000)
  maxSlots?: number | null;

  @ApiPropertyOptional({
    nullable: true,
    type: String,
    description: 'The page where people ask for a trial, http or https.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(2048)
  trialRequestUrl?: string | null;

  @ApiPropertyOptional({
    nullable: true,
    type: String,
    minLength: 32,
    description:
      'The token the service that takes trial requests presents as a bearer token. Only its fingerprint is stored; null hands it back to the environment.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MinLength(32)
  @MaxLength(512)
  trialRequestToken?: string | null;
}

export class SetSandboxClusterDto {
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'The cluster guests deploy to; null for the environment’s.',
  })
  @ValidateIf((_, v) => v !== null)
  @IsUUID()
  clusterId: string | null;

  @ApiPropertyOptional({
    description:
      'Move even though guests hold areas on the current cluster. Their areas stay where they are until they end.',
  })
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}
