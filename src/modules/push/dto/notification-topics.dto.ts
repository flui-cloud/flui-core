import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn } from 'class-validator';
import { EMAIL_HOW, EmailHow } from '../../observability/emails/email-topics';
import {
  SOLVED_NEWS,
  SolvedNews,
} from '../../observability/emails/notification-setting.entity';
import {
  NOTIFICATION_TOPICS,
  NotificationTopic,
} from '../notification-topics.core';

export class NotificationTopicDto {
  @ApiProperty({ enum: NOTIFICATION_TOPICS }) topic: NotificationTopic;
  @ApiProperty() label: string;
  @ApiProperty() hint: string;
  @ApiProperty({ description: 'Your devices tell you about it.' })
  devices: boolean;
  @ApiPropertyOptional({
    enum: EMAIL_HOW,
    description:
      'now: as it happens. daily: one email a day with all of it. never: only the Inbox. Missing when this is never emailed.',
  })
  byEmail?: EmailHow;
  @ApiProperty({
    description:
      'Only ever a warning, so it is emailed only while administrators are emailed warnings.',
  })
  onlyWarnings: boolean;
}

export class NotificationTopicsDto {
  @ApiProperty({ description: 'This installation can send email.' })
  emailAvailable: boolean;
  @ApiProperty({
    description:
      'Administrators are emailed warnings, not only what is critical.',
  })
  emailWarnings: boolean;
  @ApiProperty({
    enum: SOLVED_NEWS,
    description:
      'How you hear that a problem is over. inbox: only in the Inbox, the default. email: by email. same: by email, and on your devices when the problem rang there.',
  })
  solved: SolvedNews;
  @ApiProperty({
    type: [NotificationTopicDto],
    description: 'Only what this person can be told about.',
  })
  topics: NotificationTopicDto[];
}

export class ChooseNotificationTopicDto {
  @ApiProperty({ description: 'Your devices tell you about it.' })
  @IsBoolean()
  on: boolean;
}

export class ChooseSolvedNewsDto {
  @ApiProperty({ enum: SOLVED_NEWS })
  @IsIn(SOLVED_NEWS)
  solved: SolvedNews;
}
