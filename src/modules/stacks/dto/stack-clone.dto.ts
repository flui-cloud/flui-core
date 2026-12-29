import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { placeClause } from '../../action-cycle/copy-target.core';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { CLONING_STATES, CloningState } from '../core/stack-cloning.core';
import { DataChoiceDto } from './data-choice.dto';
import { StackCopyPlanDto } from './stack-copy.dto';
import { CopyChoicesDto } from './stack-copy-request.dto';
import {
  CopyBlockedDto,
  CopyNeedDto,
  StackInstanceDataStepDto,
  StackInstanceRealDataDto,
} from './stack-instance-response.dto';
import {
  Confirm,
  DATABASES_ASKED,
  DATA_KEYS,
  DataKeyChoiceDto,
  DataKeys,
  Databases,
  RealDataPlanDto,
  UncheckedBackups,
  StopOriginal,
  WithoutAnonymization,
  dataClause,
  quoted,
} from './stack-real-data.dto';
import { trimmed } from './stack-request.dto';

export class CloneStackDto extends CopyChoicesDto {
  @ApiProperty({
    example: 'Shop staging',
    minLength: 1,
    maxLength: 100,
    description: 'What the new stack is called, once in its project.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @trimmed
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The project the copy goes to. The one of the original when left out.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsUUID()
  projectId?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The cluster the copy runs on. The one of the original when left out.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsUUID()
  clusterId?: string;
}

export class PlanCloneWithDataDto extends CloneStackDto {
  @DataKeys(DATA_KEYS)
  dataKeys?: DataKeyChoiceDto[];

  @Databases()
  databases?: DataChoiceDto[];
}

export class CloneWithDataDto extends CloneStackDto {
  @Confirm()
  confirm: string;

  @WithoutAnonymization()
  withoutAnonymization?: boolean;

  @UncheckedBackups()
  uncheckedBackups?: boolean;

  @StopOriginal()
  stopOriginal?: number;

  @DataKeys(DATA_KEYS)
  dataKeys?: DataKeyChoiceDto[];

  @Databases(DATABASES_ASKED)
  databases?: DataChoiceDto[];
}

export class RetryStackCloneDto {
  @ApiPropertyOptional({
    description:
      'For a copy that stopped: a person looked at its data after a release that may have left it half changed, and says it is good. One that needs a check does not go on without it. An agent asks every time before sending it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  dataChecked?: boolean;
}

/** What asking for a permanent copy now would make. Nothing is made or held by it. */
export class StackClonePlanDto extends StackCopyPlanDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  projectId: string;

  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string;

  @ApiProperty({
    description:
      'True when nothing separates the networks of the copy and the original: always in the same project, and between projects of one cluster too.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  reachesOriginal: boolean;

  @ApiProperty({ type: CopyNeedDto })
  @Sensitivity(Sensitivity.PUBLIC)
  need: CopyNeedDto;

  @ApiProperty({
    enum: ['now', 'new_server', 'none'],
    nullable: true,
    description:
      '`now`: there is room. `new_server`: it would wait for a server to be added. `none`: there is none. Null when Flui could not tell.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  room: 'now' | 'new_server' | 'none' | null;

  @ApiProperty({
    type: [CopyBlockedDto],
    description:
      'What stands in the way besides the stack itself: the name, room, the cluster, a version that is not built.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  blocked: CopyBlockedDto[];
}

export class StackCloneWithDataPlanDto extends StackClonePlanDto {
  @ApiProperty({ type: RealDataPlanDto })
  @Sensitivity(Sensitivity.PUBLIC)
  realData: RealDataPlanDto;
}

export class StackCloneComponentDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string;

  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({ enum: ApplicationStatus })
  @Sensitivity(Sensitivity.PUBLIC)
  status: ApplicationStatus;
}

/** How far a permanent copy is. */
export class StackCloneDto {
  @ApiProperty({ format: 'uuid', description: 'The new stack.' })
  @Sensitivity(Sensitivity.PUBLIC)
  stackId: string;

  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  projectId: string;

  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string;

  @ApiProperty({ example: 'Shop staging' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string;

  @ApiProperty({
    enum: CLONING_STATES,
    nullable: true,
    description:
      '`making`; `failed` or `needs_check` when it stopped; `leaving` when it was given up. Null when nothing is being made: the copy is done, or the stack never was one.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  state: CloningState | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'What it is a copy of, by the name that had then.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  copyOf: string | null;

  @ApiProperty({
    type: Boolean,
    nullable: true,
    description:
      'True when nothing separates the networks of the copy and the original: always on the same cluster. Null when nothing is being made.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  reachesOriginal: boolean | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  operationId: string | null;

  @ApiProperty({ description: 'From 0 to 100.' })
  @Sensitivity(Sensitivity.PUBLIC)
  progress: number;

  @ApiProperty({
    type: [String],
    description: 'Components that do not run yet.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  waitingFor: string[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'What went wrong last and is tried again by itself.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  trouble: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why it stopped, or why it is not removed yet.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  error: string | null;

  @ApiProperty({
    type: StackInstanceRealDataDto,
    nullable: true,
    description:
      'How far the data of the original is, for a copy made with it. Null for one made without, and once the copy is done.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  realData: StackInstanceRealDataDto | null;

  @ApiProperty({
    type: [StackInstanceDataStepDto],
    description:
      'What was run on its data so far: each database copied, the steps flui.yaml has for `restored`, and how each broker was set up. Of a copy that is done only the last of these stay: `log` says what somebody still has to finish.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  steps: StackInstanceDataStepDto[];

  @ApiProperty({
    description:
      'True when it stopped before it had the data of the original: it goes on only with `cloning/retry-from-production`, which copies it again.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  copiesDataAgain: boolean;

  @ApiProperty({
    type: [StackCloneComponentDto],
    description: 'Only the applications you may read.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  components: StackCloneComponentDto[];
}

/** What a person agrees to besides the original: the name, and where when it is said. */
export function cloneClause(body: unknown): string | undefined {
  const { name, projectId, clusterId } = (body ?? {}) as Record<
    string,
    unknown
  >;
  if (!quoted(name)) return undefined;
  return [
    `called ${quoted(name)}`,
    placeClause(body) ??
      [
        quoted(projectId)
          ? `in project ${quoted(projectId)}`
          : 'in the same project',
        quoted(clusterId)
          ? `on cluster ${quoted(clusterId)}`
          : 'on the same cluster',
      ].join(', '),
  ].join(', ');
}

/** The same for one with the data of the original, and which data that is. */
export const cloneWithDataClause = (body: unknown): string =>
  [cloneClause(body), dataClause(body)].filter(Boolean).join(', ');
