import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsISO31661Alpha2,
  IsNotEmpty,
  IsOptional,
  IsString,
} from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class UpdateInferenceConnectionDto {
  @ApiPropertyOptional({ description: 'Display label' })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsNotEmpty()
  @IsString()
  label?: string;

  @ApiPropertyOptional({
    description: 'The key that takes the place of this one',
  })
  @Sensitivity(Sensitivity.CREDENTIAL)
  @IsOptional()
  @IsNotEmpty()
  @IsString()
  apiKey?: string;

  @ApiPropertyOptional({
    description: 'Country the provider answers from, as two letters, e.g. FR',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsISO31661Alpha2()
  country?: string;
}
