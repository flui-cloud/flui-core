import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { EgressPortDto } from '../../infrastructure/egress/egress.dto';
import {
  MOST_ADDRESSES,
  MOST_PORTS,
} from '../../infrastructure/egress/listed-addresses.core';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import {
  CLOSED_BECAUSE,
  ClosedBecause,
  InstanceDefaults,
  InstanceNetwork,
  NETWORK_MODES,
  networkMeans,
} from '../core/instance-settings.core';
import { NOT_MASKED } from './stack-request.dto';

export const NETWORK_ASKED =
  '`open`: it reaches the internet. `listed`: only the addresses given, on their ports. `closed`: nothing outside of its own applications and what its stack shares with it. Fixed when it is made. With data or a key of the original, and for a pull request of another repository, it is always closed, and asking for another one is refused. What its stack says when left out, else open, or closed for a pull request.';

export const SIGN_IN_ASKED =
  'False gives it addresses anybody can open, without signing in to Flui. Only where the limits allow it (`openAddresses`), never with data or a key of the original nor for a pull request of another repository, and fixed when it is made. An agent asks a person every time. What its stack says when left out, else true: but what its stack says does not count for one that shares applications with it, which is open only when this is false.';

export class ListedAddressDto {
  @ApiProperty({
    example: '198.51.100.7',
    description:
      'An IPv4 address, or a range as 198.51.100.0/24. It works on addresses, not on names: for a service known by its name, give the addresses that name leads to, and mind that they can change. Never a server of Flui nor the private network of a cluster, as far as Flui has it on record: it knows the one it made and the one written down for servers of your own, not what else is behind them. A private address only for whoever manages the cluster.',
  })
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  @Matches(NOT_MASKED, {
    message:
      'This address is a stand-in shown while details are hidden. Show them again before changing it.',
  })
  address: string;

  @ApiProperty({
    type: [EgressPortDto],
    minItems: 1,
    maxItems: MOST_PORTS,
    description: 'The rule of the cluster still counts for each of them.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MOST_PORTS)
  @ValidateNested({ each: true })
  @Type(() => EgressPortDto)
  ports: EgressPortDto[];
}

export class InstanceNetworkDto {
  @ApiProperty({ enum: NETWORK_MODES })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsIn(NETWORK_MODES)
  mode: (typeof NETWORK_MODES)[number];

  @ApiPropertyOptional({
    type: [ListedAddressDto],
    maxItems: MOST_ADDRESSES,
    description: 'Only with `listed`, which needs at least one.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MOST_ADDRESSES)
  @ValidateNested({ each: true })
  @Type(() => ListedAddressDto)
  addresses?: ListedAddressDto[];
}

export class InstanceNetworkShownDto extends InstanceNetworkDto {
  @ApiProperty({
    example:
      'This instance can reach the internet, including production services that have a public address.',
    description: 'What that lets it reach, in a sentence to show with it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  means: string;
}

export class PlannedNetworkDto extends InstanceNetworkShownDto {
  @ApiProperty({
    enum: CLOSED_BECAUSE,
    nullable: true,
    description:
      'Why its network is closed and cannot be chosen: `data` of the original is copied into it, it runs code of a `fork`, or it is given a `key` of the original. Null when it can be.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  closedBecause: ClosedBecause | null;
}

/** What the temporary instances of a stack start from when nobody says otherwise. */
export class StackInstanceDefaultsDto {
  @ApiPropertyOptional({
    minimum: 1,
    description:
      'How long one lives, in hours, unless another end is asked for. Not above `maxHours` of the limits.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsInt()
  @Min(1)
  hours?: number;

  @ApiPropertyOptional({
    type: InstanceNetworkDto,
    description:
      '`open`, `listed` or `closed`, as when one is made. One with data or a key of the original, or for a pull request of another repository, is closed whatever this says.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @ValidateNested()
  @Type(() => InstanceNetworkDto)
  network?: InstanceNetworkDto;

  @ApiPropertyOptional({
    description:
      'False gives them addresses anybody can open, without signing in to Flui, where the limits allow it. One with data or a key of the original, for a pull request of another repository, or that shares applications with the stack, asks for a sign-in whatever this says. The last may still be asked for open, by itself.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  signIn?: boolean;
}

export const networkDto = (
  { mode, addresses = [] }: InstanceNetwork,
  about?: { withOriginal?: boolean },
): InstanceNetworkShownDto => ({
  mode,
  addresses,
  means: networkMeans({ mode }, about),
});

export const defaultsDto = (
  defaults: InstanceDefaults | null | undefined,
): StackInstanceDefaultsDto | null => defaults ?? null;
