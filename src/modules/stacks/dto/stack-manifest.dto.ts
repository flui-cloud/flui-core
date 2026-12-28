import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import { MAX_MANIFEST_LENGTH } from '../core/stack-manifest.core';

export class StackManifestResponseDto {
  @ApiProperty({ example: 'shop.stack.yaml' })
  @Sensitivity(Sensitivity.PUBLIC)
  fileName: string;

  @ApiProperty({
    description:
      'The stack as a file (kind: Stack): where each application comes from, never a copy of its configuration. Variables that need a value are listed by name; their values are never here.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  manifest: string;

  @ApiProperty({
    type: [String],
    description:
      'What was chosen for these applications and the file does not carry.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];
}

export class ImportStackDto {
  @ApiProperty({ description: 'The text of a kind: Stack file.' })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_MANIFEST_LENGTH)
  manifest: string;

  @ApiProperty({
    format: 'uuid',
    description: 'The cluster its applications run on.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsUUID()
  clusterId: string;

  @ApiPropertyOptional({
    default: false,
    description:
      'Say what would be created, what is there already and what is missing, and change nothing.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  planOnly?: boolean;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: {
      type: 'object',
      additionalProperties: { type: 'string' },
    },
    description:
      'Values for the variables the file lists, by component and then by name. Those of an application from a repository are stored encrypted; those of one from the catalog are kept with its install as they are given. For what is already there they are not used.',
    example: { api: { STRIPE_SECRET_KEY: '…' } },
  })
  @Sensitivity(Sensitivity.CREDENTIAL)
  @IsOptional()
  @IsObject()
  values?: Record<string, Record<string, string>>;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string', format: 'uuid' },
    description:
      'Which application each shared dependency is, by its name in the file. Needed when the name in the file is not here, or belongs to more than one application.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsObject()
  sharedDependencies?: Record<string, string>;

  @ApiPropertyOptional({
    default: false,
    description:
      'Let applications from the catalog that keep their data on one server run on the control-plane server, for a cluster with no other.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  @IsOptional()
  @IsBoolean()
  allowMasterPlacement?: boolean;
}

export enum StackImportAction {
  /** Plan: it would be created. */
  CREATE = 'create',
  /** Plan: an earlier import created it and stopped halfway. */
  FINISH = 'finish',
  /** It is there; it is added to the stack and left as it is. */
  EXISTS = 'exists',
  /** A service that comes with another component. */
  INCLUDED = 'included',
  /** Plan: it cannot be created until something changes. */
  BLOCKED = 'blocked',
  /** Its creation was started: the build or the install goes on by itself. */
  CREATED = 'created',
  FAILED = 'failed',
}

export class StackImportComponentDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiProperty({
    description: 'Where it comes from.',
    example: 'acme/api, flui.yaml on branch main',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  source: string;

  @ApiProperty({ enum: StackImportAction, enumName: 'StackImportAction' })
  @Sensitivity(Sensitivity.PUBLIC)
  action: StackImportAction;

  @ApiProperty({ nullable: true, type: String, description: 'Why, or what.' })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  message: string | null;

  @ApiProperty({
    type: [String],
    description:
      'Variables still without a value. An application from a repository is created without them and waits for them; one from the catalog is not created until it has them.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  missingVariables: string[];

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string | null;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    type: String,
    description: 'The install to follow, for a component from the catalog.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  operationId: string | null;
}

export class StackImportDependencyDto {
  @ApiProperty({ example: 'mail' })
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiProperty({ description: 'False when nobody can tell what it is yet.' })
  @Sensitivity(Sensitivity.PUBLIC)
  found: boolean;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  @Sensitivity(Sensitivity.PUBLIC)
  applicationId: string | null;

  @ApiProperty({ nullable: true, type: String })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  message: string | null;
}

export class StackImportResponseDto {
  @ApiProperty({ example: 'Shop' })
  @Sensitivity(Sensitivity.PUBLIC)
  name: string;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    type: String,
    description: 'The stack, once there is one.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  stackId: string | null;

  @ApiProperty({ description: 'True when nothing was changed.' })
  @Sensitivity(Sensitivity.PUBLIC)
  planOnly: boolean;

  @ApiProperty({
    description:
      'Plan: nothing stops the import. Import: every component is there or was started; otherwise import the same file again to add what is missing.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  ok: boolean;

  @ApiProperty({ type: [StackImportComponentDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  components: StackImportComponentDto[];

  @ApiProperty({ type: [StackImportDependencyDto] })
  @Sensitivity(Sensitivity.PUBLIC)
  sharedDependencies: StackImportDependencyDto[];

  @ApiProperty({ type: [String] })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];
}
