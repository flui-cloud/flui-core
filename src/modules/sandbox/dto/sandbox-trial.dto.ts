import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsEmail,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  SandboxTrialCohort,
  SandboxTrialState,
} from '../entities/sandbox-trial.entity';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

/** Where a guest's trial stands, as their own screens show it. */
export class SandboxSessionTrialDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: SandboxTrialState, example: 'active' })
  state: SandboxTrialState;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: SandboxTrialCohort, example: 'standard' })
  cohort: SandboxTrialCohort;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    example: 30,
    description: 'Length in days. The clock starts at the first deploy.',
  })
  days: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  startedAt: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  endsAt: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    example: 23,
    description:
      'Whole days left, rounded up. The full length while the trial waits for a first deploy, 0 once it ended.',
  })
  daysLeft: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    type: String,
    description:
      'Set once the trial ended: until then the stopped applications can still be read and their databases downloaded.',
  })
  graceEndsAt: string | null;
}

export class SandboxTrialDto extends SandboxSessionTrialDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  id: string;

  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @ApiProperty({ nullable: true, type: String })
  email: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  userId: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  endedAt: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  invitedAt: string | null;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ nullable: true, type: String })
  note: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: [Number],
    example: [7],
    description: 'Reminders already mailed, in days before the end.',
  })
  remindersSent: number[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    nullable: true,
    enum: ['sent', 'pending', 'unreachable'],
    description:
      'For an ended trial: whether the end was mailed. While it is `pending` the area is not deleted.',
  })
  endNotice: 'sent' | 'pending' | 'unreachable' | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  lastSeenAt: string | null;

  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'The space the guest holds now, if any.',
  })
  area: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ nullable: true, type: String })
  areaExpiresAt: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: 'How many times an operator invited, extended or ended it.',
  })
  changes: number;
}

export class SandboxTrialInvitationResultDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: SandboxTrialDto })
  trial: SandboxTrialDto;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Whether the invitation was mailed. False when no mail connection is configured: the invitation stands, tell the person yourself.',
  })
  mailed: boolean;
}

export class SandboxTrialRedemptionDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: SandboxTrialState, example: 'waiting' })
  state: SandboxTrialState;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    example: 30,
    description: 'The length of the trial, counted from the first deploy.',
  })
  days: number;
}

export class RedeemSandboxTrialInvitationDto {
  @Sensitivity(Sensitivity.CREDENTIAL)
  @ApiProperty({
    description:
      'The code from the invitation link, the value of its `invite` parameter.',
  })
  @IsString()
  @MaxLength(64)
  code: string;
}

export class RequestSandboxTrialDto {
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @ApiProperty({ example: 'ada@example.com' })
  @IsEmail()
  @MaxLength(255)
  email: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiPropertyOptional({
    example: 'Asked on flui.cloud. Wants to run: an API with PostgreSQL',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class SandboxTrialRequestResultDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Whether the invitation was mailed. False when no mail connection is configured.',
  })
  mailed: boolean;
}

export class InviteSandboxTrialDto {
  @ApiProperty({ example: 'ada@example.com' })
  @IsEmail()
  @MaxLength(255)
  email: string;

  @ApiPropertyOptional({
    description:
      'One of the first users: the early length instead of the standard one.',
  })
  @IsOptional()
  @IsBoolean()
  early?: boolean;

  @ApiPropertyOptional({
    example: 45,
    description: 'A length of its own, in days, instead of the cohort’s.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  days?: number;

  @ApiPropertyOptional({ example: 'Met at the meetup' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ExtendSandboxTrialDto {
  @ApiPropertyOptional({
    example: 30,
    description:
      'Days to add, counted from the later of the current end and now. The only form accepted before the trial started.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  days?: number;

  @ApiPropertyOptional({
    example: '2027-03-31',
    description: 'The new end, instead of a number of days.',
  })
  @IsOptional()
  @IsISO8601()
  until?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class EndSandboxTrialDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
