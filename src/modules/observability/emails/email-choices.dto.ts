import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';
import { EMAIL_TOPICS, EmailTopic } from './email-topics';

export class EmailTopicDto {
  @ApiProperty({ enum: EMAIL_TOPICS }) topic: EmailTopic;
  @ApiProperty() label: string;
  @ApiProperty({ description: 'You are emailed about it.' }) on: boolean;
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
  @ApiProperty() @IsBoolean() on: boolean;
}
