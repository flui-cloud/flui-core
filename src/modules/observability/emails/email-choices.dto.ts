import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional } from 'class-validator';
import { EMAIL_HOW, EMAIL_TOPICS, EmailHow, EmailTopic } from './email-topics';

export class EmailTopicDto {
  @ApiProperty({ enum: EMAIL_TOPICS }) topic: EmailTopic;
  @ApiProperty() label: string;
  @ApiProperty({ description: 'You are emailed about it.' }) on: boolean;
  @ApiProperty({
    enum: EMAIL_HOW,
    description:
      'now: as it happens. daily: one email a day with all of it. never: only the Inbox.',
  })
  how: EmailHow;
  @ApiProperty({
    description:
      'Only ever a warning, so it is emailed only while administrators are emailed warnings.',
  })
  onlyWarnings: boolean;
}

export class EmailChoicesDto {
  @ApiProperty({ description: 'This installation can send email.' })
  available: boolean;
  @ApiProperty({
    description:
      'Administrators are emailed warnings, not only what is critical.',
  })
  warnings: boolean;
  @ApiProperty({
    type: [EmailTopicDto],
    description: 'Only what this person can be emailed about.',
  })
  topics: EmailTopicDto[];
}

export class ChooseEmailDto {
  @ApiPropertyOptional({
    description: 'The same as how: now or never. Left out when how is given.',
  })
  @IsOptional()
  @IsBoolean()
  on?: boolean;

  @ApiPropertyOptional({ enum: EMAIL_HOW })
  @IsOptional()
  @IsIn(EMAIL_HOW)
  how?: EmailHow;
}
