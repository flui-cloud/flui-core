import { IsBoolean, IsNotEmpty, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { CloudProvider } from '../../providers/enums/cloud-provider.enum';
import { IsKnownProvider } from '../../providers/core/known-providers';

export class CreateBearerTokenDto {
  @ApiProperty({
    description: 'Provider type',
    enum: CloudProvider,
    example: CloudProvider.CONTABO,
  })
  @IsNotEmpty()
  @IsKnownProvider()
  provider: CloudProvider;

  @ApiProperty({ description: 'Client ID for provider authentication' })
  @IsNotEmpty()
  @IsString()
  client_id: string;

  @ApiProperty({ description: 'Client secret for provider authentication' })
  @IsNotEmpty()
  @IsString()
  client_secret: string;

  @ApiProperty({ description: 'Username for provider authentication' })
  @IsNotEmpty()
  @IsString()
  username: string;

  @ApiProperty({ description: 'Password for provider authentication' })
  @IsNotEmpty()
  @IsString()
  password: string;

  @ApiProperty({ description: 'Save credentials and auto refresh token' })
  @IsNotEmpty()
  @IsBoolean()
  save_credentials: boolean;
}
