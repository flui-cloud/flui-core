import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { CopyBlockedDto } from './stack-instance-response.dto';
import { DELIVERIES } from './preview-settings.dto';
import {
  PreviewWorkflowChangeDto,
  PreviewWorkflowDoneDto,
} from './stack-previews-plan.dto';
import { StackPreviewsDto } from './stack-previews.dto';

export class RemoveForkPreviewsDto {
  @ApiPropertyOptional({
    enum: DELIVERIES,
    default: 'push',
    description:
      'How the workflow for forks is changed in the repositories: committed to their default branch, or proposed there in a pull request.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsIn(DELIVERIES)
  delivery?: (typeof DELIVERIES)[number];
}

export class SetForkPreviewsDto extends RemoveForkPreviewsDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'The only cluster their code runs on. Not the one of the stack, nor the one Flui runs on.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsUUID()
  clusterId: string;
}

export class ForkPreviewsPlanDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string;

  @ApiProperty({ type: String, nullable: true })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  clusterName: string | null;

  @ApiProperty({
    type: [PreviewWorkflowChangeDto],
    description:
      'The file Flui would add to each repository. The secrets are there already.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  adds: PreviewWorkflowChangeDto[];

  @ApiProperty({
    type: [CopyBlockedDto],
    description: 'Why it would be refused. Empty when it would not.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  blocked: CopyBlockedDto[];

  @ApiProperty({ type: [String], description: 'What Flui sees to.' })
  @Sensitivity(Sensitivity.PUBLIC)
  protects: string[];

  @ApiProperty({
    type: [String],
    description:
      'What stays possible for whoever writes such a pull request. Show it before asking for a decision.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  doesNotProtect: string[];

  @ApiProperty({
    type: [String],
    description:
      'What somebody has to see to for an instance to be made: a setting of GitHub, or what asks people to sign in on that cluster.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  needs: string[];

  @ApiProperty({
    type: [String],
    description:
      'What Flui found on that cluster and such code could get to: other applications, the key of a provider. Also what stays behind when this changes the cluster.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  found: string[];
}

export class SavedForkPreviewsDto extends StackPreviewsDto {
  @ApiProperty({
    type: [PreviewWorkflowDoneDto],
    description: 'What was done in the repositories by this request.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  changed: PreviewWorkflowDoneDto[];
}
