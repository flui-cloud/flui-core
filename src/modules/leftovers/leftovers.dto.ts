import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../mask/decorators/sensitivity.decorator';
import { LeftoverKind } from './leftovers.core';

export class LeftoverDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: [
      'application-parts',
      'project-space',
      'copy-space',
      'service',
      'install',
      'stopped-removal',
    ],
    description:
      'What it is: parts of a deleted application still on the server, the ' +
      'space of a deleted project, the space of a backup that was loaded ' +
      'into a copy, a database or service created for a ' +
      'deleted application, an install recorded as removed whose ' +
      'applications are still active, or a removal an earlier version left ' +
      'open, which goes on only when a person asks for it again.',
  })
  kind: LeftoverKind;

  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @ApiProperty({
    description:
      'The application, project or install it belongs to. For a service, the ' +
      'install to remove.',
  })
  id: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ example: 'shop' })
  name: string;

  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @ApiPropertyOptional({ example: 'p-web-team' })
  space?: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ type: [String], example: ['Deployment/shop'] })
  parts: string[];

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    type: Boolean,
    nullable: true,
    description: 'Whether it may still hold data. Null when not known.',
  })
  holdsData: boolean | null;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty()
  reason: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ description: 'What to do about it. Flui does not do it.' })
  suggestion: string;
}

export class ClusterLeftoversDto {
  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @ApiProperty()
  clusterId: string;

  @Sensitivity(Sensitivity.TENANT_IDENTITY)
  @ApiProperty()
  clusterName: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'False when the cluster could not be read. `leftovers` then holds only ' +
      'what Flui knows from its own records, and nothing in it means "clean".',
  })
  verified: boolean;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiPropertyOptional({ description: 'Why it could not be read.' })
  note?: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ type: [LeftoverDto] })
  leftovers: LeftoverDto[];
}

export class LeftoversDto {
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({ type: [ClusterLeftoversDto] })
  clusters: ClusterLeftoversDto[];
}
