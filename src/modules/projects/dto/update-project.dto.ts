import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { ProjectInstanceLimitsDto } from '../../stacks/dto/instance-limits.dto';

export class UpdateProjectDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  color?: string;

  @ApiPropertyOptional({
    type: ProjectInstanceLimitsDto,
    nullable: true,
    description:
      'The limits of the temporary instances of this project, all of them. Null follows the installation.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @ValidateNested()
  @Type(() => ProjectInstanceLimitsDto)
  instanceLimits?: ProjectInstanceLimitsDto | null;
}
