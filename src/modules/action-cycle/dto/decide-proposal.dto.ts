import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { PROPOSAL_DECISION, ProposalDecision } from '../action-cycle.core';

export class DecideProposalDto {
  @ApiProperty({
    enum: Object.values(PROPOSAL_DECISION),
    description:
      'once — Flui carries this call out and keeps nothing; always — Flui carries it out and ' +
      'records a standing permission for this exact action and resource; deny — refuse it.',
  })
  @IsIn(Object.values(PROPOSAL_DECISION))
  decision: ProposalDecision;

  @ApiPropertyOptional({
    description:
      'The name of the resource, typed by the person. Required to allow a request with `confirmByName`.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  confirmName?: string;

  @ApiPropertyOptional({
    description:
      'With `always`: how many days the permission lasts. Without it, until it is taken back.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  expiresInDays?: number;
}

export class SettleCommandDto {
  @ApiProperty({
    description: 'Whether the person found that the change went through.',
  })
  @IsBoolean()
  happened: boolean;
}
