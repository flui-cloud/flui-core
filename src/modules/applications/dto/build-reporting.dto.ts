import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { IsBoolean, IsOptional } from 'class-validator';

export class BuildReportingAppDto {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174000' })
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty({ example: 'shop-api' })
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;
}

export class BuildReportingDto {
  @ApiProperty({
    example: 'acme/shop',
    nullable: true,
    description: 'Null when the application is not built from a repository.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  repository: string | null;

  @ApiProperty({
    nullable: true,
    description:
      'Why Flui cannot read the repository on GitHub. Until it can, finished builds stay on record and are not released.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  connectionProblem: string | null;

  @ApiProperty({
    description:
      'Several applications of this repository expect different values of one shared secret, so the builds of some of them cannot report back.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  needsRepair: boolean;

  @ApiProperty({
    type: [BuildReportingAppDto],
    description:
      'The applications sharing the secret, among those you see: a repair touches those whose workflow reads it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  applications: BuildReportingAppDto[];

  @ApiProperty({
    example: 0,
    description: 'How many more share it that you cannot see.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  hiddenApplications: number;
}

export class RepairBuildReportingDto {
  @ApiPropertyOptional({
    default: false,
    description:
      'Replace the secret even when nothing looks wrong, for instance because it was changed on GitHub.',
  })
  @IsOptional()
  @IsBoolean()
  @Sensitivity(Sensitivity.PUBLIC)
  force?: boolean;
}

export class BuildReportingRepairDto {
  @ApiProperty({ type: [BuildReportingAppDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  repaired: BuildReportingAppDto[];

  @ApiProperty({
    type: [BuildReportingAppDto],
    description:
      'Left as they were: their workflow does not read the shared secret. Deploying them again from Flui gives each a secret of its own.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  skipped: BuildReportingAppDto[];
}
