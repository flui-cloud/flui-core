import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

export class ConversationScopeDto {
  @ApiPropertyOptional({
    description:
      'The project the chat is about. Left out, the chat is about the installation.',
  })
  @IsOptional()
  @IsUUID()
  projectId?: string;
}

export class ConversationSummaryDto {
  @ApiProperty() id: string;
  @ApiProperty() title: string;
  @ApiProperty({ type: String, nullable: true }) projectId: string | null;
  @ApiProperty() lastUsedAt: Date;
  @ApiProperty({ description: 'An answer is being written right now.' })
  answering: boolean;
  @ApiProperty({
    description: 'It stopped on something only you can allow.',
  })
  waiting: boolean;
}

export class ConversationDto extends ConversationSummaryDto {
  @ApiProperty({
    type: 'array',
    items: { type: 'object', additionalProperties: true },
    description: 'What was said, with the steps and links of each answer.',
  })
  messages: unknown[];

  @ApiProperty({
    type: 'array',
    items: { type: 'object', additionalProperties: true },
    description: 'The actions that wait for you.',
  })
  pending: unknown[];
}
