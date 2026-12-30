import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { CLONING_STATES, CloningState } from '../core/stack-cloning.core';
import { StackLinkSource } from '../core/stack-links.core';
import { SharedDependencyOnCopy, StackOrigin } from '../entities/stack.entity';
import { StackInstanceDefaultsDto } from './instance-settings.dto';

export class StackComponentApplicationDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  slug: string;

  @ApiProperty({ description: 'Its own name inside the stack.' })
  @Sensitivity(Sensitivity.PUBLIC)
  componentName: string;

  @ApiProperty({ enum: ApplicationStatus })
  @Sensitivity(Sensitivity.PUBLIC)
  status: ApplicationStatus;
}

export class StackComponentResponseDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    type: String,
    description: 'Set when the component is an install from the catalog.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  catalogInstallId: string | null;

  @ApiProperty({
    nullable: true,
    type: String,
    description: 'What that install is called.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  catalogInstallName: string | null;

  @ApiProperty({
    nullable: true,
    type: String,
    description:
      'Where that install is reached, once it is running and if it has a public address. Null when you may not read all of it.',
  })
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  catalogInstallUrl: string | null;

  @ApiProperty({ type: [StackComponentApplicationDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  applications: StackComponentApplicationDto[];
}

export class StackSharedDependencyResponseDto {
  @ApiProperty({ example: 'mail' })
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    type: String,
    description:
      'Null when it is an address, or an application you cannot see.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string | null;

  @ApiProperty({ nullable: true, type: String })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationName: string | null;

  @ApiProperty({
    nullable: true,
    type: String,
    description:
      'Null when it is an application, or when the stack is `partial`: only who may read all of it sees its addresses.',
  })
  @Sensitivity(Sensitivity.NETWORK_IDENTIFIER)
  address: string | null;

  @ApiProperty({
    enum: SharedDependencyOnCopy,
    enumName: 'SharedDependencyOnCopy',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  onCopy: SharedDependencyOnCopy;

  @ApiProperty({
    description:
      'True when what it is cannot be shown: an application you may not read or that is gone, or an address of a `partial` stack.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  unavailable: boolean;

  @ApiProperty({
    description: 'True when it was an application and that was deleted.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  deleted: boolean;
}

export class CopiedDataDto {
  @ApiProperty({
    example: 'Shop',
    description: 'The stack the data comes from, by the name it had then.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  from: string;

  @ApiProperty({ type: String, format: 'date-time' })
  @Sensitivity(Sensitivity.PUBLIC)
  at: string;

  @ApiProperty({
    description:
      'True when no step declared as anonymizing passed its check on some of it: names and addresses of people were copied as they are in the original.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  notAnonymized: boolean;

  @ApiProperty({
    description:
      'True when nothing separates the networks of the copy and the original: always on the same cluster.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  reachesOriginal: boolean;
}

export class StackResponseDto {
  @ApiProperty({
    description:
      'The stack’s id once saved. Until then `install:<id>` or `app:<id>`, after the install or application it was worked out from.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  id: string;

  @ApiProperty({
    description:
      'False for an install or an application nobody has grouped: it is shown as a stack and nothing is stored.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  saved: boolean;

  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  projectId: string;

  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  slug: string;

  @ApiProperty({
    enum: StackOrigin,
    enumName: 'StackOrigin',
    nullable: true,
    description: 'How it was made; null when it is not saved.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  origin: StackOrigin | null;

  @ApiProperty({
    type: [StackComponentResponseDto],
    description: 'Only the applications you may read.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  components: StackComponentResponseDto[];

  @ApiProperty({
    enum: CLONING_STATES,
    nullable: true,
    description:
      'Set while the stack is being made as a permanent copy of another one: `making`; `failed` or `needs_check` when it stopped; `leaving` when it was given up. Null for every finished stack.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  cloning: CloningState | null;

  @ApiProperty({
    type: CopiedDataDto,
    nullable: true,
    description:
      'Of a permanent copy made with the data of its original: that it holds it, for as long as the stack exists. Null for every other stack.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  copiedData: CopiedDataDto | null;

  @ApiProperty({
    description: 'True when the stack holds applications you may not read.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  partial: boolean;

  @ApiProperty({ type: [StackSharedDependencyResponseDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  sharedDependencies: StackSharedDependencyResponseDto[];

  @ApiProperty({
    type: StackInstanceDefaultsDto,
    nullable: true,
    description:
      'What its temporary instances start from when nobody says otherwise, those of its pull requests included. Null when it says nothing.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  instanceDefaults: StackInstanceDefaultsDto | null;

  @ApiProperty({ type: Date, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  createdAt: Date | null;

  @ApiProperty({ type: Date, nullable: true })
  @Sensitivity(Sensitivity.PUBLIC)
  updatedAt: Date | null;
}

export enum StackNoticeKind {
  /** A component uses an application the stack does not mention. */
  UNDECLARED_LINK = 'undeclared-link',
  /** A shared dependency was deleted. */
  DEPENDENCY_GONE = 'dependency-gone',
  /** A component was moved to another cluster and is out of the stack. */
  COMPONENT_MOVED = 'component-moved',
  /** Its applications are stopped while the last of their data is copied. */
  STOPPED_FOR_COPY = 'stopped-for-copy',
}

export class StackNoticeDto {
  @ApiProperty({ enum: StackNoticeKind, enumName: 'StackNoticeKind' })
  @Sensitivity(Sensitivity.PUBLIC)
  kind: StackNoticeKind;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  message: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'The application it uses, for an undeclared link.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  linkedApplicationId?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The temporary instance the applications are stopped for, for `stopped-for-copy`. Left out when it is a permanent copy.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  instanceId?: string;

  @ApiPropertyOptional({
    description: 'The variable that names it. Never what the variable holds.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  variable?: string;
}

export class StackPreviewFilesDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string;

  @ApiProperty({ example: 'acme/shop' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  repository: string;
}

export class StackDetailResponseDto extends StackResponseDto {
  @ApiProperty({
    type: [StackNoticeDto],
    description: 'What to look at. Nothing in the stack changes because of it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  notices: StackNoticeDto[];

  @ApiPropertyOptional({
    type: [StackPreviewFilesDto],
    description:
      'Components with files for previews in their repository. Flui takes them out once the application leaves the stack or is deleted.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  previewFiles?: StackPreviewFilesDto[];
}

export class StackLinkDto {
  @ApiProperty({ enum: StackLinkSource, enumName: 'StackLinkSource' })
  @Sensitivity(Sensitivity.PUBLIC)
  source: StackLinkSource;

  @ApiProperty({
    format: 'uuid',
    description: 'The application that uses the other.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  fromApplicationId: string;

  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  toApplicationId: string;

  @ApiPropertyOptional({
    description: 'The variable that names it. Never what the variable holds.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  variable?: string;
}

export class StackSuggestionDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiProperty()
  @Sensitivity(Sensitivity.PUBLIC)
  slug: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  @Sensitivity(Sensitivity.PUBLIC)
  projectId: string | null;

  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  clusterId: string;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    type: String,
    description: 'The stack it is already in, which it would have to leave.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  stackId: string | null;

  @ApiProperty({ type: [StackLinkDto], description: 'Why it is proposed.' })
  @Sensitivity(Sensitivity.PUBLIC)
  reasons: StackLinkDto[];
}

export class StackSuggestionsResponseDto {
  @ApiProperty({ format: 'uuid' })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string;

  @ApiProperty({
    type: [StackSuggestionDto],
    description: 'Applications of the same project that could be components.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  components: StackSuggestionDto[];

  @ApiProperty({
    type: [StackSuggestionDto],
    description:
      'Applications it uses that cannot be components: of another project, or in another stack.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  sharedDependencies: StackSuggestionDto[];
}
