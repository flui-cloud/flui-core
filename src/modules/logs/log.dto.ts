import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { Sensitivity } from '../mask/decorators/sensitivity.decorator';

const LEVELS = ['error', 'warning', 'info', 'debug'] as const;
const FLOORS = ['all', 'warning', 'error'] as const;
const KINDS = ['application', 'server', 'flui'] as const;

const list = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.split(',').filter(Boolean) : value;
const flag = ({ value }: { value: unknown }) =>
  value === 'true' || value === true;

export class LogScopeQueryDto {
  @ApiPropertyOptional({
    description:
      'Applications to read, by id, separated by commas. Leave out applications, servers and flui to read everything you may see.',
  })
  @IsOptional()
  @Transform(list)
  @IsArray()
  @ArrayMaxSize(200)
  @IsUUID(undefined, { each: true })
  applications?: string[];

  @ApiPropertyOptional({
    description:
      'Servers to read, by id, separated by commas. With a cluster, by name too.',
  })
  @IsOptional()
  @Transform(list)
  @IsArray()
  @ArrayMaxSize(200)
  @Matches(/^[\w.:-]{1,128}$/, { each: true })
  servers?: string[];

  @ApiPropertyOptional({ description: "Flui's own parts." })
  @IsOptional()
  @Transform(flag)
  @IsBoolean()
  flui?: boolean;

  @ApiPropertyOptional({ description: 'Only what is on this cluster.' })
  @IsOptional()
  @IsUUID()
  clusterId?: string;

  @ApiPropertyOptional({
    description: 'ISO 8601. Default: an hour before the end. Kept 7 days.',
  })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({ description: 'ISO 8601. Default: now.' })
  @IsOptional()
  @IsISO8601()
  to?: string;

  @ApiPropertyOptional({ description: 'Lines with this text, in any case.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;
}

export class LogsQueryDto extends LogScopeQueryDto {
  @ApiPropertyOptional({
    enum: FLOORS,
    default: 'all',
    description: 'At least this serious: warning brings the errors too.',
  })
  @IsOptional()
  @IsIn(FLOORS)
  level?: (typeof FLOORS)[number];

  @ApiPropertyOptional({ minimum: 10, maximum: 1000, default: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(10)
  @Max(1000)
  limit?: number;

  @ApiPropertyOptional({
    description: '`before` of the last answer, to go further back.',
  })
  @IsOptional()
  @Matches(/^\d{16,19}$/)
  before?: string;

  @ApiPropertyOptional({
    description: '`newest` of the last answer, for only what came after.',
  })
  @IsOptional()
  @Matches(/^\d{16,19}$/)
  after?: string;

  @ApiPropertyOptional({
    description:
      'False for every single line. By default the same line within ten minutes is one, with how many times.',
  })
  @IsOptional()
  @Transform(flag)
  @IsBoolean()
  together?: boolean;
}

export class LogSourceDto {
  @ApiProperty({ enum: KINDS }) kind: (typeof KINDS)[number];
  @ApiPropertyOptional({ type: String, nullable: true }) id: string | null;
  @ApiProperty() name: string;
  @ApiPropertyOptional({ type: String, nullable: true })
  clusterId: string | null;
}

export class LogLineDto {
  @ApiProperty({ description: 'When, in nanoseconds: it tells lines apart.' })
  ns: string;
  @ApiProperty({ description: 'The last time it was written.' }) at: string;
  @ApiProperty({ description: 'The first time, when it was written again.' })
  firstAt: string;
  @ApiProperty() times: number;
  @ApiProperty({ type: LogSourceDto }) source: LogSourceDto;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'The copy of the application, or the service that wrote it.',
  })
  part: string | null;
  @ApiProperty({ enum: LEVELS }) level: (typeof LEVELS)[number];
  @ApiProperty() text: string;
  @ApiPropertyOptional({
    type: Object,
    nullable: true,
    additionalProperties: { type: 'string' },
    description: 'What else the line said, when it was written as data.',
  })
  fields: Record<string, string> | null;
}

export class LogsDto {
  @ApiProperty({ type: [LogLineDto], description: 'Newest first.' })
  lines: LogLineDto[];
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Pass it as `before` for earlier lines. Null: no more.',
  })
  before: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Pass it as `after` for what is written from now on.',
  })
  newest: string | null;
  @ApiProperty() from: string;
  @ApiProperty() to: string;
}

export class LogBucketDto {
  @ApiProperty({ description: 'When it starts.' }) at: string;
  @ApiProperty() errors: number;
  @ApiProperty() warnings: number;
  @ApiProperty() others: number;
}

export class LogSourceCountDto extends LogSourceDto {
  @ApiProperty() errors: number;
  @ApiProperty() warnings: number;
  @ApiProperty({
    description: 'Plain lines. 0 when `everyLine` is false.',
  })
  others: number;
  @ApiProperty({
    description:
      'It wrote something in the range. When `everyLine` is false, whatever was searched for.',
  })
  wrote: boolean;
}

export class LogOverviewDto {
  @ApiProperty({
    type: [LogSourceCountDto],
    description: 'All you may read, whatever was asked for.',
  })
  sources: LogSourceCountDto[];
  @ApiProperty({
    type: [LogBucketDto],
    description: 'How much was written over time, by what was asked for.',
  })
  buckets: LogBucketDto[];
  @ApiProperty({ description: 'Seconds in one bucket.' }) step: number;
  @ApiProperty({
    description:
      'Plain lines are counted too. False for more than a day: only errors and warnings are.',
  })
  everyLine: boolean;
  @ApiProperty({ description: 'Servers and Flui itself are included.' })
  infrastructure: boolean;
  @ApiProperty() from: string;
  @ApiProperty() to: string;
}

const EVENTS = ['problem', 'solved', 'change'] as const;

export class LogEventsQueryDto extends OmitType(LogScopeQueryDto, [
  'search',
] as const) {}

export class LogEventDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: EVENTS }) kind: (typeof EVENTS)[number];
  @ApiProperty() at: string;
  @ApiProperty({ description: 'The whole sentence, with the name in it.' })
  title: string;
  @ApiProperty({ description: 'The same in a few words, without the name.' })
  short: string;
  @ApiPropertyOptional({ type: String, nullable: true })
  detail: string | null;
  @ApiProperty({ enum: ['critical', 'warning', 'info'] }) severity: string;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Why, when it is a problem: the `cause` of GET /problems.',
  })
  cause: string | null;
  @ApiPropertyOptional({
    type: LogSourceDto,
    nullable: true,
    description:
      'Null for what is under your applications and not yours to open.',
  })
  source: LogSourceDto | null;
}

export class LogEventsDto {
  @ApiProperty({ type: [LogEventDto], description: 'Newest first.' })
  events: LogEventDto[];
}

export class SignInsQueryDto {
  @ApiProperty({
    description: 'The server, by id, or by name together with clusterId.',
  })
  @Matches(/^[\w.:-]{1,128}$/)
  server: string;

  @ApiPropertyOptional({ description: 'The cluster a named server is in.' })
  @IsOptional()
  @IsUUID()
  clusterId?: string;

  @ApiPropertyOptional({
    description: 'ISO 8601. Default: an hour before the end. Kept 7 days.',
  })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({ description: 'ISO 8601. Default: now.' })
  @IsOptional()
  @IsISO8601()
  to?: string;
}

export class SignInCountDto {
  @ApiProperty() name: string;
  @ApiProperty() times: number;
}

export class RefusedAddressDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  address: string;
  @ApiProperty() times: number;
  @ApiProperty({
    type: [String],
    description: 'The names it tried most, three at most.',
  })
  names: string[];
}

export class SignInDto {
  @ApiProperty() user: string;
  @ApiProperty()
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  address: string;
  @ApiProperty({
    description:
      "With a certificate Flui issues for minutes: Flui's own way in.",
  })
  withCertificate: boolean;
  @ApiProperty() times: number;
  @ApiProperty() lastAt: string;
}

export class SignInsDto {
  @ApiProperty({ type: LogSourceDto }) server: LogSourceDto;
  @ApiProperty() from: string;
  @ApiProperty() to: string;
  @ApiProperty({ description: 'Connections that tried and were refused.' })
  refused: number;
  @ApiProperty({
    description:
      'An address that was refused also got in, without a certificate.',
  })
  refusedThenIn: boolean;
  @ApiProperty({ type: [RefusedAddressDto], description: 'Most often first.' })
  addresses: RefusedAddressDto[];
  @ApiProperty({ type: [SignInCountDto], description: 'Most often first.' })
  names: SignInCountDto[];
  @ApiProperty({ type: [SignInDto] }) accepted: SignInDto[];
  @ApiProperty({ description: 'Of the last seven days, those with refusals.' })
  daysWithRefusals: number;
  @ApiProperty({
    description:
      'There was more than Flui reads at once: the numbers are lower than the real ones.',
  })
  partial: boolean;
}
