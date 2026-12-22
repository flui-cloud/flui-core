import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class ReportRebuildStepDto {
  @ApiPropertyOptional({
    description:
      'Why the step failed. Omit it to record the step as done; a failure moves nothing forward.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  error?: string;
}
