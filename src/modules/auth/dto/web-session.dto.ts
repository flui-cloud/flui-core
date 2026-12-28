import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

export class StartSignInDto {
  @ApiPropertyOptional({
    description: 'The page of the dashboard to come back to.',
    example: '/apps/shop',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  returnTo?: string;

  @ApiPropertyOptional({ description: 'Ask which account to use.' })
  @IsOptional()
  @IsBoolean()
  switchAccount?: boolean;
}

export class SignInAddressDto {
  @ApiProperty({ description: 'Where to send the browser.' })
  url: string;
}

export class FinishSignInDto {
  @ApiProperty() @IsString() @MaxLength(512) state: string;
  @ApiProperty() @IsString() @MaxLength(4096) code: string;
}

export class SignedInDto {
  @ApiProperty({ example: '/apps/shop' }) returnTo: string;
}

export class SignedOutDto {
  @ApiPropertyOptional({
    description:
      'Where to send the browser so the identity provider signs it out too.',
  })
  url?: string;
}

export class WebSessionDto {
  @ApiProperty() id: string;
  @ApiProperty({ example: 'Safari on iPhone' }) device: string;
  @ApiProperty() createdAt: Date;
  @ApiProperty() lastSeenAt: Date;
  @ApiProperty() expiresAt: Date;
  @ApiProperty({ description: 'The browser that asks.' }) current: boolean;
  @ApiProperty({
    description: 'It shows a notification when the Inbox has something new.',
  })
  notifications: boolean;
}

export class EndedSessionsDto {
  @ApiProperty() ended: number;
}
