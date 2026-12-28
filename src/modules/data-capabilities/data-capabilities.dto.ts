import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../mask/decorators/sensitivity.decorator';
import {
  ComponentDataCapabilities,
  DataCapability,
} from './data-capabilities.core';
import {
  DATA_LIMITS,
  DATA_MODES,
  DATA_REACHES,
  DATA_STATES,
  DataLimit,
  DataMode,
  DataReach,
  DataState,
} from './data-capabilities.types';

export class DataCapabilityProofDto {
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() testedAt: string;
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() release: string;
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() note: string;
}

export class DataCapabilityDto implements DataCapability {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: DATA_MODES,
    description:
      'What the new, independent instance starts with. empty: no data. seeded: example data. restore: a backup. pitr: the data at a chosen moment. live_clone: the data of the running source. volume_copy: a copy of its volume.',
  })
  mode: DataMode;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: DATA_REACHES,
    description: 'Where the new instance runs, compared with the source.',
  })
  reach: DataReach;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: DATA_STATES,
    description:
      'supported: works, with a recorded proof on a real cluster for this version. unverified: written, not proven. partial: some steps are missing. unsupported: not possible today.',
  })
  state: DataState;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: DATA_LIMITS,
    nullable: true,
    description:
      'Whose limit it is when partial or unsupported: flui, the installed version, or the engine.',
  })
  limit: DataLimit | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, nullable: true })
  method: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, nullable: true })
  reason: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'What the source notices while it runs.',
  })
  sourceImpact: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [String] })
  requirements: string[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: DataCapabilityProofDto, nullable: true })
  proof: DataCapabilityProofDto | null;
}

export class DataCapabilitiesDto implements ComponentDataCapabilities {
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() applicationId: string;
  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() name: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Null when the application stores nothing Flui knows of.',
  })
  datastore: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: String, nullable: true })
  label: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Read from the image tag; null when the tag names none.',
  })
  version: string | null;

  @Sensitivity(Sensitivity.PUBLIC) @ApiProperty() holdsData: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Set when the answers are not about the version installed.',
  })
  notice: string | null;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({ type: [DataCapabilityDto] })
  capabilities: DataCapabilityDto[];
}
