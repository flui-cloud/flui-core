import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { ApplicationCategory } from '../enums/application-category.enum';
import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationResponseDto } from './application-response.dto';

export enum ApplicationGroupType {
  STANDALONE = 'standalone',
  COMPOSED = 'composed',
}

export class ApplicationGroupInstallDto {
  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiPropertyOptional({
    description: 'Its public address, once something answers there.',
  })
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  url?: string;
}

export class ApplicationGroupDto {
  @ApiProperty({
    description:
      'Group identity: the CatalogInstall id for composed groups, the stack id for a saved stack (only with `stacks=true`), the application id for standalone.',
  })
  id: string;

  @ApiProperty({ enum: ApplicationGroupType })
  type: ApplicationGroupType;

  @ApiProperty({
    description:
      'Stack display name (e.g. "Nextcloud") for composed groups, or the app name for standalone.',
  })
  name: string;

  @ApiProperty()
  slug: string;

  @ApiProperty({
    enum: ApplicationStatus,
    description:
      'Worst-of status across components for composed groups; the app status for standalone.',
  })
  status: ApplicationStatus;

  @ApiProperty({ enum: ApplicationCategory })
  category: ApplicationCategory;

  @ApiProperty()
  clusterId: string;

  @ApiPropertyOptional({
    description:
      'Public URL of the primary component, when the stack exposes one.',
  })
  url?: string;

  @ApiPropertyOptional({
    description:
      'Internal URL of the primary component, for a group exposed only inside the cluster.',
  })
  internalUrl?: string;

  @ApiPropertyOptional({
    description: 'Catalog slug for catalog-installed groups.',
  })
  catalogSlug?: string;

  @ApiPropertyOptional()
  catalogInstallId?: string;

  @ApiPropertyOptional({
    description:
      'True when its install from the catalog stopped short: the applications may run, and a step of their setup is still missing. `POST /catalog/installs/:id/resume` finishes it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  setupUnfinished?: boolean;

  @ApiPropertyOptional({
    description:
      'Set when the group is a saved stack, which is only shown with `stacks=true`. It then has no `catalogInstallId`: its applications can come from several places, and removing them is done one component at a time.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  stackId?: string;

  @ApiPropertyOptional({
    type: [ApplicationGroupInstallDto],
    description:
      'The installs from the catalog among the components of a saved stack, by the `catalogInstallId` of the component. Only with `stackId`.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  installs?: ApplicationGroupInstallDto[];

  @ApiPropertyOptional({
    description: 'Id of the primary component within a composed group.',
  })
  primaryComponentId?: string;

  @ApiProperty({ description: 'Number of component apps (1 for standalone).' })
  componentCount: number;

  @ApiProperty({
    nullable: true,
    description:
      'Replicas asked for across every component; null when no component says. For a standalone app, its own.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  replicas: number | null;

  @ApiProperty({
    type: [ApplicationResponseDto],
    description:
      'Component apps; a single-element array for standalone groups.',
  })
  components: ApplicationResponseDto[];

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;
}
