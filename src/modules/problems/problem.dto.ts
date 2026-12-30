import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { PROBLEM_CAUSES, PROBLEM_PLACES } from './problem.words';

export const PROBLEM_STATUSES = ['open', 'over', 'all'] as const;
export type ProblemStatus = (typeof PROBLEM_STATUSES)[number];

export class ProblemDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ enum: ['application', 'server', 'cluster', 'installation'] })
  subjectKind: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  subjectId: string | null;

  @ApiProperty()
  subjectName: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  clusterId: string | null;

  @ApiProperty({ enum: PROBLEM_CAUSES })
  cause: string;

  @ApiProperty({ description: 'The whole sentence, with the name in it' })
  title: string;

  @ApiProperty({ description: 'The same without the name' })
  short: string;

  @ApiProperty({ description: 'What it means, in one or two sentences' })
  means: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'What was measured, when an alert reported it',
  })
  detail: string | null;

  @ApiProperty({ enum: ['critical', 'warning', 'info'] })
  severity: string;

  @ApiProperty({
    enum: PROBLEM_PLACES,
    description: 'Where to look, or what to change',
  })
  place: string;

  @ApiProperty()
  since: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Null while it is still a problem',
  })
  endedAt: string | null;

  @ApiProperty({
    description:
      'True when it only stopped being reported: endedAt is when it was last seen',
  })
  endIsRough: boolean;

  @ApiProperty({ description: 'How many times it was reported' })
  times: number;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'The diagnosis with the evidence and the change it proposes: GET /applications/:id/crash-diagnoses/:diagnosisId',
  })
  diagnosisId: string | null;
}

export class ProblemsDto {
  @ApiProperty({ type: [ProblemDto] })
  problems: ProblemDto[];

  @ApiProperty({ description: 'How many of those asked for are still open' })
  open: number;

  @ApiProperty({
    description:
      'False when problems of servers and clusters were left out, because the caller does not manage the infrastructure',
  })
  infrastructure: boolean;
}

export class ApplicationProblemsQueryDto {
  @ApiPropertyOptional({
    enum: PROBLEM_STATUSES,
    description: 'open: still a problem. over: past ones. Default: all.',
  })
  @IsOptional()
  @IsIn(PROBLEM_STATUSES)
  status?: ProblemStatus;

  @ApiPropertyOptional({ minimum: 1, maximum: 200, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class ProblemsQueryDto extends ApplicationProblemsQueryDto {
  @ApiPropertyOptional({ description: 'Only what is on this cluster' })
  @IsOptional()
  @IsUUID()
  clusterId?: string;

  @ApiPropertyOptional({
    description: 'Only this server, by name. Its applications are left out.',
  })
  @IsOptional()
  @IsString()
  server?: string;
}
