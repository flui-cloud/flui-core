import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class KnownBuildDto {
  @ApiProperty({ example: 'ghcr.io/acme/shop:3f9a2c1' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  imageRef: string;

  @ApiProperty({ nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  commitSha: string | null;

  @ApiProperty({ nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  finishedAt: Date | null;
}

export class LastReleaseDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  at: Date;

  @ApiProperty({ description: 'It went back to an earlier version.' })
  @Sensitivity(Sensitivity.PUBLIC)
  rollback: boolean;

  @ApiProperty({
    nullable: true,
    description: 'Who asked for it. Null when nobody did, or it is not known.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  by: string | null;

  @ApiProperty({
    nullable: true,
    enum: ['user', 'agent', 'ci', 'push', 'system'],
    description:
      'Where it came from: a person, an agent of theirs, a build they asked for, or a push to the branch. Null for releases made before this was recorded.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  origin: string | null;
}

export class SupersededBuildDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string;

  @ApiProperty({ example: 'main' })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  branch: string;

  @ApiProperty({
    type: KnownBuildDto,
    nullable: true,
    description:
      'The build it runs. Null when that build is not on record, so whether it is older than the newest is not known.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  running: KnownBuildDto | null;

  @ApiProperty({ type: KnownBuildDto })
  @Sensitivity(Sensitivity.PUBLIC)
  newest: KnownBuildDto;

  @ApiProperty({
    type: LastReleaseDto,
    nullable: true,
    description:
      'An application somebody took back on purpose is listed too: this tells it apart.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  lastRelease: LastReleaseDto | null;
}
