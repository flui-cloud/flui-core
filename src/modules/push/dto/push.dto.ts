import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { NOTIFY_LEVELS, NotifyLevel } from '../notification-choice.entity';

export const NOTIFY_ABOUT = ['application', 'project'] as const;
export type NotifyAbout = (typeof NOTIFY_ABOUT)[number];

export class PushStateDto {
  @ApiProperty({
    description:
      'False when the caller is not a browser signed in to the dashboard: only one of those can be told.',
  })
  available: boolean;
  @ApiProperty({ description: 'The key a browser registers with.' })
  publicKey: string;
  @ApiPropertyOptional({
    description:
      'The sign-in of this browser. A new one means notifications have to be registered again.',
  })
  browser?: string;
  @ApiProperty({ description: 'This browser is told.' }) on: boolean;
  @ApiProperty({
    description:
      'Finished work too, not only what waits for an answer or went wrong.',
  })
  everything: boolean;
  @ApiProperty({
    description:
      'Notifications name what they are about, on the locked screen too. When false they only say that there is something.',
  })
  names: boolean;
}

export class TurnOnPushDto {
  @ApiProperty({ description: 'The address the browser was given.' })
  @IsString()
  @MaxLength(2048)
  endpoint: string;

  @ApiProperty() @IsString() @MaxLength(200) p256dh: string;
  @ApiProperty() @IsString() @MaxLength(100) auth: string;
  @ApiPropertyOptional({
    description:
      'Finished work too. It counts only until the person decides it for all their devices; left out, this browser hears what the others do.',
  })
  @IsOptional()
  @IsBoolean()
  everything?: boolean;
  @ApiPropertyOptional({ description: 'Left out, it stays as it is.' })
  @IsOptional()
  @IsBoolean()
  names?: boolean;
}

export class NotificationChoiceDto {
  @ApiProperty({ enum: NOTIFY_ABOUT }) about: NotifyAbout;
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty({ enum: NOTIFY_LEVELS }) level: NotifyLevel;
}

export class NotificationAboutDto {
  @ApiProperty({ enum: NOTIFY_ABOUT }) about: NotifyAbout;
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiPropertyOptional({
    enum: NOTIFY_LEVELS,
    description: 'Missing when nothing was chosen.',
  })
  level?: NotifyLevel;
}

export class ChooseNotificationsDto {
  @ApiProperty({
    enum: NOTIFY_LEVELS,
    description:
      'all: finished work too. important: what waits for you or went wrong. nothing: only the Inbox.',
  })
  @IsIn(NOTIFY_LEVELS)
  level: NotifyLevel;
}

export class PushTestDto {
  @ApiProperty({
    description: 'The notification service of the browser took the message.',
  })
  sent: boolean;
}
