import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { PreviewSwitchesDto } from './preview-settings.dto';

export const PREVIEW_WORKFLOW_STATES = [
  'installed',
  'missing',
  'not_possible',
] as const;
export const PREVIEW_STATES = [
  'watched',
  'building',
  'waiting',
  'stopped',
  'closed',
  'not_followed',
] as const;

export class PreviewComponentDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string;

  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({
    enum: PREVIEW_WORKFLOW_STATES,
    description:
      '`installed`: Flui can build its pull requests. `missing`: it has to be set up first. `not_possible`: it is not built from a repository Flui is connected to.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  workflow: (typeof PREVIEW_WORKFLOW_STATES)[number];

  @ApiProperty({ type: String, nullable: true, example: 'acme/shop' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  repository: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why it is not `installed`.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  reason: string | null;
}

export class PreviewPullRequestDto {
  @ApiProperty({ example: 'acme/shop' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  repository: string;

  @ApiProperty({ example: 42 })
  @Sensitivity(Sensitivity.PUBLIC)
  number: number;

  @ApiProperty({ description: 'Its commits come from another repository.' })
  @Sensitivity(Sensitivity.PUBLIC)
  fork: boolean;

  @ApiProperty({ description: 'Its last commit, when Flui looked.' })
  @Sensitivity(Sensitivity.PUBLIC)
  commit: string;

  @ApiProperty({
    enum: PREVIEW_STATES,
    description:
      '`watched`: nothing to do now. `building`: its last commit is being built. `waiting`: something stands in the way, and Flui looks again by itself. `stopped`: this commit does not go on; another commit starts over, or somebody asks again. `closed`: the pull request is. `not_followed`: previews are no longer set up in its repository, so Flui does not see what becomes of it; its instance, if it has one, goes away at its end.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  state: (typeof PREVIEW_STATES)[number];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'In words, what stands in the way.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  note: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The temporary instance there is for it now.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  instanceId: string | null;

  @ApiProperty({
    type: Date,
    nullable: true,
    description:
      'When that instance goes away by itself, with the data in it: at its own end, or earlier once the pull request is closed and the settings remove it then. Null without an instance.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  goesAwayAt: Date | null;
}

export class ForkPreviewsDto {
  @ApiProperty({ format: 'uuid', description: 'The only cluster they run on.' })
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string;

  @ApiProperty({
    format: 'uuid',
    description:
      'The administrator who allowed it: what Flui does by itself for them is done in their name.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  by: string;

  @ApiProperty({ format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  at: string;
}

export class StackPreviewsDto extends PreviewSwitchesDto {
  @ApiProperty({
    type: ForkPreviewsDto,
    nullable: true,
    description:
      'Pull requests that come from other repositories. Null: none is built or run. Once an administrator of Flui allows them, the switches above count for them too.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  forks: ForkPreviewsDto | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'What keeps Flui from doing what is on: who it is done for, or a repository GitHub no longer answers for or lets it write in. Null while all is well.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  problem: string | null;

  @ApiProperty({
    type: [PreviewComponentDto],
    description: 'The applications of the stack you may read.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  components: PreviewComponentDto[];

  @ApiProperty({
    type: [PreviewPullRequestDto],
    description:
      'The pull requests Flui follows or followed for this stack, newest first.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  pullRequests: PreviewPullRequestDto[];
}
