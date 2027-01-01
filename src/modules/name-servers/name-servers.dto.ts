import { BadRequestException } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
} from 'class-validator';
import {
  DEFAULT_NAME_SERVERS,
  MOST_NAME_SERVERS,
  NameServersChoice,
  wrongChoice,
} from '../infrastructure/clusters/utils/name-servers.core';

export class NameServersChoiceDto {
  @ApiProperty({
    enum: ['addresses', 'provider'],
    description:
      "`addresses`: the ones in `servers`. `provider`: the ones each server's provider gives it.",
  })
  @IsIn(['addresses', 'provider'])
  source: 'addresses' | 'provider';

  @ApiPropertyOptional({
    type: [String],
    maxItems: MOST_NAME_SERVERS,
    example: ['9.9.9.10', '1.1.1.1'],
    description:
      'IPv4 addresses, in the order they are asked. Needed with `addresses`, one at least.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MOST_NAME_SERVERS)
  @IsString({ each: true })
  servers?: string[];
}

export function choiceOf(dto: NameServersChoiceDto): NameServersChoice {
  return dto.source === 'provider'
    ? { source: 'provider' }
    : {
        source: 'addresses',
        servers: (dto.servers ?? []).map((one) => one.trim()),
      };
}

/** What a new cluster starts with; refused here, before anything is bought. */
export function chosenNameServers(dto: {
  nameServers?: NameServersChoiceDto;
  provider: string;
}): NameServersChoice {
  if (!dto.nameServers) return DEFAULT_NAME_SERVERS;
  const choice = choiceOf(dto.nameServers);
  const wrong = wrongChoice(choice, dto.provider);
  if (wrong) throw new BadRequestException(wrong);
  return choice;
}
