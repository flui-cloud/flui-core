import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class PlanInstallValuesDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    description:
      'The cluster whose master to reconstruct. Omitted means the control cluster.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  clusterId?: string;
}

export class ApplyInstallValuesDto extends PlanInstallValuesDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'The plan id the dry run returned.' })
  @IsString()
  @IsNotEmpty()
  planId: string;
}

export class ConfirmInstallValuesDto extends PlanInstallValuesDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Name → value, for values no file on the master proves, such as the domain the installation was created with.',
    example: { FLUI_BASE_DOMAIN: 'cloud.example.com' },
  })
  @IsObject()
  values: Record<string, string>;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({
    description:
      'Record them. Without it, only shows what would be recorded, what is refused and what Flui sees on the cluster.',
  })
  @IsOptional()
  @IsBoolean()
  apply?: boolean;
}
