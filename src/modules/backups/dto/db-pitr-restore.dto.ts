import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Length,
} from 'class-validator';
import { FROM_TEMPORARY_INSTANCE } from '../utils/last-backup.util';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class DbPitrRestoreDto {
  @ApiProperty({ description: 'Display name for the restored install.' })
  @IsString()
  @Length(1, 120)
  name: string;

  @ApiPropertyOptional({
    description:
      'Target cluster for the new install (defaults to the source app cluster).',
  })
  @IsOptional()
  @IsUUID()
  clusterId?: string;

  @ApiPropertyOptional({
    description:
      'ISO-8601 instant to recover to; omit for latest (end of WAL).',
  })
  @IsOptional()
  @IsISO8601()
  recoveryTargetTime?: string;

  @ApiPropertyOptional({ default: false, description: FROM_TEMPORARY_INSTANCE })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  fromTemporaryInstance?: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    default: false,
    description:
      'Create the database even if the cluster does not have the memory it may use at peak. It can then be slow or be stopped, and so can what runs beside it.',
  })
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}
