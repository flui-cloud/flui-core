import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class AccessRequestScopeDto {
  @ApiProperty({ enum: ['application', 'project', 'cluster'] })
  @IsIn(['application', 'project', 'cluster'])
  kind: 'application' | 'project' | 'cluster';

  @ApiPropertyOptional({
    description: 'The application (id or slug) or the cluster (id or name)',
  })
  @IsOptional()
  @IsString()
  id?: string;

  @ApiPropertyOptional({ description: 'The project slug' })
  @IsOptional()
  @IsString()
  slug?: string;
}

export class CreateAccessRequestDto {
  @ApiProperty({ type: AccessRequestScopeDto })
  @ValidateNested()
  @Type(() => AccessRequestScopeDto)
  scope: AccessRequestScopeDto;

  @ApiProperty({ description: 'Why, in a sentence: the owner decides on it.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  reason: string;

  @ApiProperty({
    description: 'How long, in minutes; at most FLUI_ACCESS_REQUEST_MAX_HOURS.',
  })
  @IsInt()
  @Min(15)
  durationMinutes: number;
}

export class DecideAccessRequestDto {
  @ApiPropertyOptional({ description: 'Shorter than asked, never longer.' })
  @IsOptional()
  @IsInt()
  @Min(15)
  durationMinutes?: number;

  @ApiPropertyOptional({ description: 'A word for whoever asked.' })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}
