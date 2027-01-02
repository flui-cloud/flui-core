import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class ModelOfferDto {
  @ApiProperty({ description: 'The provider it belongs to' })
  @Sensitivity(Sensitivity.PUBLIC)
  provider: string;

  @ApiProperty({ description: 'How the provider calls the service' })
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiPropertyOptional({ description: 'These models are offered as beta' })
  @Sensitivity(Sensitivity.PUBLIC)
  beta?: boolean;

  @ApiProperty({ description: 'OpenAI-compatible base URL' })
  @Sensitivity(Sensitivity.PUBLIC)
  baseUrl: string;

  @ApiProperty({
    description: 'Where the provider says requests are processed',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  answersFrom: string;

  @ApiProperty({ description: 'The page with the price of each model' })
  @Sensitivity(Sensitivity.PUBLIC)
  pricingUrl: string;

  @ApiProperty({ description: 'How the provider calls the key' })
  @Sensitivity(Sensitivity.PUBLIC)
  keyLabel: string;

  @ApiProperty({ description: 'Where the key is made' })
  @Sensitivity(Sensitivity.PUBLIC)
  keyHint: string;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    description: 'How to make the key, one page of the console at a time',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  guide?: Record<string, unknown>;
}

export class ConnectModelOfferDto {
  @ApiProperty({ description: 'The key made for the models' })
  @Sensitivity(Sensitivity.CREDENTIAL)
  @IsNotEmpty()
  @IsString()
  apiKey: string;

  @ApiPropertyOptional({ description: 'Make this the default connection' })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}
