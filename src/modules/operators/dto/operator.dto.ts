import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { ActionRequestDto } from '../../action-cycle/dto/action-request.dto';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { IsKnownProvider } from '../../providers/core/known-providers';
import { OPERATOR_ACTIONS } from '../operator-tools';
import {
  LIMIT_BOUNDS,
  RUN_REASON,
  RUN_STATUS,
  RunReason,
  RunStatus,
  SUSPENDED_BY,
  SuspendedBy,
  WATCHES,
  Watch,
} from '../operators.core';

const ACTION_NAMES = OPERATOR_ACTIONS.map((action) => action.name);
const REACH_MAX = 50;

export const INSTRUCTIONS_MAX = 2_000;

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class OperatorLimitsInputDto {
  @ApiPropertyOptional({
    minimum: LIMIT_BOUNDS.runsPerDay.min,
    maximum: LIMIT_BOUNDS.runsPerDay.max,
    default: LIMIT_BOUNDS.runsPerDay.usual,
    description: 'How many times it may look at something in 24 hours.',
  })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_BOUNDS.runsPerDay.min)
  @Max(LIMIT_BOUNDS.runsPerDay.max)
  runsPerDay?: number;

  @ApiPropertyOptional({
    minimum: LIMIT_BOUNDS.tokensPerDay.min,
    maximum: LIMIT_BOUNDS.tokensPerDay.max,
    default: LIMIT_BOUNDS.tokensPerDay.usual,
    description: 'How many AI tokens it may use in 24 hours.',
  })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_BOUNDS.tokensPerDay.min)
  @Max(LIMIT_BOUNDS.tokensPerDay.max)
  tokensPerDay?: number;

  @ApiPropertyOptional({
    minimum: LIMIT_BOUNDS.triesPerProblem.min,
    maximum: LIMIT_BOUNDS.triesPerProblem.max,
    default: LIMIT_BOUNDS.triesPerProblem.usual,
    description:
      'After how many looks at the same problem in 24 hours it stops and tells you. The looks of all your Operators count together.',
  })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_BOUNDS.triesPerProblem.min)
  @Max(LIMIT_BOUNDS.triesPerProblem.max)
  triesPerProblem?: number;

  @ApiPropertyOptional({
    minimum: LIMIT_BOUNDS.pauseMinutes.min,
    maximum: LIMIT_BOUNDS.pauseMinutes.max,
    default: LIMIT_BOUNDS.pauseMinutes.usual,
    description:
      'How long it leaves an application alone after a look or a change.',
  })
  @IsOptional()
  @IsInt()
  @Min(LIMIT_BOUNDS.pauseMinutes.min)
  @Max(LIMIT_BOUNDS.pauseMinutes.max)
  pauseMinutes?: number;
}

export class CreateOperatorDto {
  @ApiProperty({ minLength: 1, maxLength: 60, example: 'Shop on call' })
  @Transform(trimmed)
  @IsString()
  @Length(1, 60)
  name: string;

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    description:
      'The applications it looks after. With `projectIds`, at least one in all.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(REACH_MAX)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  applicationIds?: string[];

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    description: 'The projects whose applications it looks after.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(REACH_MAX)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  projectIds?: string[];

  @ApiPropertyOptional({
    enum: WATCHES,
    isArray: true,
    description:
      'What makes it start by itself. Empty: only when you ask it to.',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(WATCHES, { each: true })
  watches?: Watch[];

  @ApiPropertyOptional({
    enum: ACTION_NAMES,
    isArray: true,
    description:
      'The changes it may ask you for. Empty: it looks and tells you, and changes nothing.',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(ACTION_NAMES, { each: true })
  actions?: string[];

  @ApiPropertyOptional({
    maxLength: INSTRUCTIONS_MAX,
    nullable: true,
    description:
      'What matters to you about these applications. It cannot widen what the Operator may do.',
  })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(INSTRUCTIONS_MAX)
  instructions?: string | null;

  @ApiPropertyOptional({
    format: 'uuid',
    nullable: true,
    description: 'The AI connection it uses. Left out: the usual one.',
  })
  @IsOptional()
  @IsUUID()
  connectionId?: string | null;

  @ApiPropertyOptional({ enum: CloudProvider, nullable: true })
  @IsOptional()
  @IsKnownProvider()
  provider?: CloudProvider | null;

  @ApiPropertyOptional({ maxLength: 200, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  model?: string | null;

  @ApiPropertyOptional({ type: OperatorLimitsInputDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => OperatorLimitsInputDto)
  limits?: OperatorLimitsInputDto;
}

export class UpdateOperatorDto extends PartialType(CreateOperatorDto) {}

export class RunOperatorDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  applicationId: string;

  @ApiPropertyOptional({
    maxLength: 500,
    description: 'What you want it to look into.',
  })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(500)
  question?: string;
}

export class OperatorRunsQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  operatorId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  applicationId?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 30 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class NamedDto {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
}

export class OperatorLimitsDto {
  @ApiProperty() runsPerDay: number;
  @ApiProperty() tokensPerDay: number;
  @ApiProperty() triesPerProblem: number;
  @ApiProperty() pauseMinutes: number;
}

export class OperatorTodayDto {
  @ApiProperty() runs: number;
  @ApiProperty() tokens: number;
}

export class OperatorDto {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty({ type: [NamedDto] }) applications: NamedDto[];
  @ApiProperty({ type: [NamedDto] }) projects: NamedDto[];
  @ApiProperty({ enum: WATCHES, isArray: true }) watches: Watch[];
  @ApiProperty({ enum: ACTION_NAMES, isArray: true }) actions: string[];
  @ApiPropertyOptional({ type: String, nullable: true })
  instructions?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  connectionId?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  provider?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) model?: string | null;
  @ApiProperty({ type: OperatorLimitsDto }) limits: OperatorLimitsDto;
  @ApiProperty({
    type: OperatorTodayDto,
    description: 'What it used in the last 24 hours.',
  })
  today: OperatorTodayDto;
  @ApiProperty({ description: 'It is looking at something now.' })
  working: boolean;
  @ApiPropertyOptional({ type: Date, nullable: true })
  suspendedAt?: Date | null;
  @ApiPropertyOptional({ enum: Object.values(SUSPENDED_BY), nullable: true })
  suspendedReason?: SuspendedBy | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) lastRunAt?: Date | null;
  @ApiProperty() createdAt: Date;
}

export class RunTriggerDto {
  @ApiProperty({ enum: [...WATCHES, 'person'] }) kind: string;
  @ApiProperty() title: string;
  @ApiPropertyOptional({ type: String, nullable: true }) detail?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  severity?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) at?: string | null;
}

export class LookedAtDto {
  @ApiProperty() label: string;
  @ApiProperty({ description: 'False when it could not be read.' })
  ok: boolean;
  @ApiProperty() at: string;
}

export class RunConclusionDto {
  @ApiProperty() headline: string;
  @ApiProperty({ type: String, nullable: true }) cause: string | null;
  @ApiProperty({ type: String, nullable: true }) advice: string | null;
  @ApiProperty({ enum: ['nothing_to_do', 'needs_person', 'asked'] })
  verdict: string;
}

export class OperatorRunDto {
  @ApiProperty() id: string;
  @ApiProperty() operatorId: string;
  @ApiProperty() operatorName: string;
  @ApiProperty({ type: NamedDto }) application: NamedDto;
  @ApiProperty({ type: RunTriggerDto }) trigger: RunTriggerDto;
  @ApiProperty({ enum: Object.values(RUN_STATUS) }) status: RunStatus;
  @ApiPropertyOptional({ enum: Object.values(RUN_REASON), nullable: true })
  reason?: RunReason | null;
  @ApiProperty({ type: [LookedAtDto] }) looked: LookedAtDto[];
  @ApiPropertyOptional({
    type: RunConclusionDto,
    nullable: true,
    description: 'What it concluded, in its own words. It can be wrong.',
  })
  conclusion?: RunConclusionDto | null;
  @ApiPropertyOptional({
    type: ActionRequestDto,
    description:
      'The change it asked for, with the answer and what became of it. Written by Flui, not by the Operator.',
  })
  request?: ActionRequestDto;
  @ApiProperty() tokens: number;
  @ApiProperty() createdAt: Date;
  @ApiPropertyOptional({ type: Date, nullable: true }) startedAt?: Date | null;
  @ApiPropertyOptional({ type: Date, nullable: true })
  finishedAt?: Date | null;
}

export class OperatorChoiceDto {
  @ApiProperty() name: string;
  @ApiProperty() label: string;
}

export class OperatorBoundDto {
  @ApiProperty({
    enum: ['runsPerDay', 'tokensPerDay', 'triesPerProblem', 'pauseMinutes'],
  })
  name: string;
  @ApiProperty() min: number;
  @ApiProperty() max: number;
  @ApiProperty() usual: number;
}

export class OperatorOptionsDto {
  @ApiProperty({ type: [OperatorChoiceDto] }) watches: OperatorChoiceDto[];
  @ApiProperty({ type: [OperatorChoiceDto] }) actions: OperatorChoiceDto[];
  @ApiProperty({ type: [OperatorBoundDto] }) limits: OperatorBoundDto[];
  @ApiProperty() max: number;
}
