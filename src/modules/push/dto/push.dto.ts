import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsString, MaxLength } from 'class-validator';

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
}

export class TurnOnPushDto {
  @ApiProperty({ description: 'The address the browser was given.' })
  @IsString()
  @MaxLength(2048)
  endpoint: string;

  @ApiProperty() @IsString() @MaxLength(200) p256dh: string;
  @ApiProperty() @IsString() @MaxLength(100) auth: string;
  @ApiProperty() @IsBoolean() everything: boolean;
}

export class PushTestDto {
  @ApiProperty({
    description: 'The notification service of the browser took the message.',
  })
  sent: boolean;
}
