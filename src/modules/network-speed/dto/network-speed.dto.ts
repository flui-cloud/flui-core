import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class NetworkPlaceDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  id: string;
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty()
  name: string;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  provider: string;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  region: string;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'False when it is stopped or not working' })
  running: boolean;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'False when the others have no way to reach it' })
  reachable: boolean;
}

export class NetworkLinkDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  id: string;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'The place that measures' })
  from: string;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  to: string;
}

export class NetworkLiveStateDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When measuring stops, or null when it is not under way',
  })
  until: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'Milliseconds from now to `until`' })
  leftMs: number;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Milliseconds from now to when to ask for the next turn, for as long as somebody is looking. Null after the last one',
  })
  askAgainInMs: number | null;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    type: [String],
    description: 'Places that could not start measuring, by name',
  })
  notMeasuring: string[];
}

export class NetworkSpeedDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [NetworkPlaceDto] })
  places: NetworkPlaceDto[];
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [NetworkLinkDto] })
  links: NetworkLinkDto[];
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ description: 'Places beyond the ones that are measured' })
  left: number;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: NetworkLiveStateDto })
  live: NetworkLiveStateDto;
}

export class NetworkSampleDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  link: string;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, format: 'date-time' })
  at: Date;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: Number, nullable: true, description: 'Milliseconds' })
  ms: number | null;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Between the quickest answer and the slowest',
  })
  spread: number | null;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  sent: number;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty()
  lost: number;
}

export class NetworkLiveMessageDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ enum: ['sample', 'over', 'heartbeat'] })
  type: string;
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description: '`link`, `at` and `ms` (null: no answer) on a sample',
  })
  data: object;
}
