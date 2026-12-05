import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class SandboxSpaceAmountDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    type: String,
    example: '250m',
    description: 'In use now, as the cluster counts it; null when unknown.',
  })
  used: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: '2', description: 'What the space may hold.' })
  hard: string;
}

export class SandboxSpaceQuotaDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: SandboxSpaceAmountDto, description: 'CPU requested.' })
  cpu: SandboxSpaceAmountDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: SandboxSpaceAmountDto,
    description: 'Memory requested.',
  })
  memory: SandboxSpaceAmountDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: SandboxSpaceAmountDto,
    description: 'Disk claimed by volumes.',
  })
  storage: SandboxSpaceAmountDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: SandboxSpaceAmountDto, description: 'Running copies.' })
  pods: SandboxSpaceAmountDto;
}

export class SandboxSpaceApplicationDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  id: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  name: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  slug: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 'running' })
  status: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ example: 1 })
  replicas: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String, example: '100m' })
  cpuRequest: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String, example: '128Mi' })
  memoryRequest: string | null;
}

/**
 * A signed-in guest's own share of the demo: what they may use, what they use,
 * and where it runs, named by provider and region only. Nothing of the cluster
 * beyond that: its machines and load belong to the installation and to the
 * other guests on it.
 */
export class SandboxSpaceDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'False until the first deploy takes a space.',
  })
  hasArea: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String, example: 'hetzner' })
  provider: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String, example: 'nbg1' })
  region: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: SandboxSpaceQuotaDto })
  quota: SandboxSpaceQuotaDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [SandboxSpaceApplicationDto] })
  applications: SandboxSpaceApplicationDto[];
}
