import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { CatalogInstallStatus } from '../enums/catalog-install-status.enum';
import { ResourceOverrides } from '../entities/catalog-install.entity';
import {
  KeptServiceDto,
  RemovedServiceDto,
} from '../../applications/dto/application-response.dto';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';

export class UnfinishedInstallDto {
  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    enum: ['start', 'step'],
    description:
      '`start`: the app took too long to start. `step`: it runs, and one of the last steps of its setup failed.',
  })
  stoppedAt: 'start' | 'step';

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiPropertyOptional({ description: 'Name of the step that failed.' })
  step?: string;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiPropertyOptional({ description: 'Why that step failed.' })
  reason?: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'Flui will try again by itself once its applications run. False after three tries, and for a building block.',
  })
  finishesAlone: boolean;
}

export class CatalogInstallResponseDto {
  @ApiProperty() id: string;
  @ApiProperty() slug: string;
  @ApiProperty() displayName: string;
  @ApiProperty() catalogAppDefinitionId: string;
  @ApiProperty() clusterId: string;
  @ApiProperty({ enum: CatalogInstallStatus }) status: CatalogInstallStatus;
  @ApiPropertyOptional() operationId?: string;
  @ApiProperty({ type: [String] }) applicationIds: string[];
  @ApiPropertyOptional() requestedDomain?: string;

  @ApiPropertyOptional({
    description:
      'FQDN actually provisioned by Flui (either the requestedDomain or the auto-assigned one from the cluster DNS zone). Populated once the install reaches RUNNING. Null when skipEndpoint=true or the cluster has no DNS zone.',
  })
  resolvedFqdn?: string;

  @ApiProperty({
    description:
      'Whether endpoint provisioning was skipped. When true the user must configure DNS/TLS manually after install.',
  })
  skipEndpoint: boolean;

  @ApiProperty({
    description:
      'Whether dedicated-storage components were allowed to schedule on the control-plane node (set at install when the cluster had no worker). Defaults to false.',
  })
  allowMasterPlacement: boolean;

  @ApiPropertyOptional({
    description:
      'Effective resource overrides applied to this install (echoed from the install DTO). Null/undefined when the manifest defaults were accepted as-is.',
  })
  resourceOverrides?: ResourceOverrides;

  @ApiPropertyOptional({
    description:
      'For clients (manifests with spec.linkedBuildingBlocks): the CatalogInstall id of the building block this client is currently connected to. Derived on read from the client application env (the externalSecretRef → BB application → BB catalog install) — never stored on the install row, so it always reflects the actual running configuration. Null when the client is not connected (never connected, or disconnected via POST /installs/:id/disconnect). Always null for non-client apps. Use POST /installs/:id/connect with body { targetInstallId } to change it.',
  })
  connectedInstallId?: string | null;

  @ApiPropertyOptional({
    description:
      'Catalog slug of the building block this client is currently connected to (e.g. "postgresql", "mariadb", "valkey"). Same source of truth as connectedInstallId — derived from the client application env. Provided as a denormalization so the FE can render "Connected to <engine>" badges, pre-select filters in the Switch dialog, and choose engine-specific UI without a second GET to resolve the target install. Null when not connected.',
    example: 'postgresql',
  })
  connectedSlug?: string | null;

  @ApiPropertyOptional() errorMessage?: string;

  @Sensitivity(Sensitivity.PUBLIC)
  @ApiProperty({
    description:
      'True for a FAILED install that can go on from where it stopped: its applications are there, and `POST /catalog/installs/:id/resume` finishes what is missing. Flui does it by itself once they are all running, three times at most.',
  })
  canResume: boolean;

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiPropertyOptional({
    type: () => UnfinishedInstallDto,
    nullable: true,
    description:
      'What an install that stopped short was doing. Null when it broke off for another reason, told by `errorMessage`.',
  })
  unfinished?: UnfinishedInstallDto | null;

  @ApiProperty() createdAt: Date;
  @ApiProperty() updatedAt: Date;
}

export class CatalogUninstallResponseDto extends CatalogInstallResponseDto {
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    type: [RemovedServiceDto],
    description:
      'Databases and other services created only for this install, removed ' +
      'with it together with their data.',
  })
  servicesRemoved: RemovedServiceDto[];

  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @ApiProperty({
    type: [KeptServiceDto],
    description: 'Services left running, with their data, and why.',
  })
  servicesKept: KeptServiceDto[];
}
