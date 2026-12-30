import { ApiProperty } from '@nestjs/swagger';
import { Sensitivity } from '../../mask/decorators/sensitivity.decorator';
import {
  PREVIEW_NOTE_CODES,
  type PreviewNoteCode,
} from '../previews/preview-notes.core';
import {
  CopyPlanNeededDto,
  CopyPlanToConfirmDto,
  CopyPlanVariableDto,
} from './stack-copy.dto';
import { CopyBlockedDto } from './stack-instance-response.dto';
import { PreviewSwitchesDto } from './preview-settings.dto';
import { StackPreviewsDto } from './stack-previews.dto';

export class PreviewWorkflowChangeDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({ example: 'acme/shop' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  repository: string;

  @ApiProperty({ example: 'main' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  branch: string;

  @ApiProperty({ example: '.github/workflows/preview-flui-api.yml' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  path: string;

  @ApiProperty({
    type: [String],
    description: 'The names of the secrets of the repository it goes with.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  secrets: string[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The whole file, when it is added.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  workflowYaml: string | null;
}

export class PreviewRemovedNowDto {
  @ApiProperty({ example: 'acme/shop' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  repository: string;

  @ApiProperty({ description: 'The number of the pull request.' })
  @Sensitivity(Sensitivity.PUBLIC)
  number: number;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Null when you may not read the instance.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  instanceId: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'Shop (k3x9q2)',
    description: 'Null when you may not read the instance.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  name: string | null;

  @ApiProperty({
    type: Boolean,
    nullable: true,
    description:
      'Its PostgreSQL and MariaDB databases are backed up first, and it goes once they are stored. Null when you may not read the instance.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  backedUp: boolean | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Why they are not, and whether it then goes at once or stays until somebody chooses. Null when they are, when `lastBackup` is off, and when you may not read the instance.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notBackedUpBecause: string | null;

  @ApiProperty({
    type: Boolean,
    nullable: true,
    description:
      'It cannot be backed up, so it is not removed until somebody chooses. False when it goes. Null when Flui could not tell, and when you may not read the instance.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  stays: boolean | null;
}

export class PreviewNoteDto {
  @ApiProperty({
    enum: PREVIEW_NOTE_CODES,
    enumName: 'PreviewNoteCode',
    description:
      'What it is about, whatever its words. `left_behind`: an instance stays where previews are not set up any more. `removes_now`: instances go once this is saved. `closed_unknown`: GitHub did not say whether some go too. `no_last_backup`: none can be made as things are. `last_backups`: what they hold, and what goes without one. `not_checked`: Flui could not tell now what an instance would be. `uses_original`: whoever opens an instance uses something of the original through it. `open_to_anybody`: the instances ask for no sign-in. `values_readable`: whoever can open a pull request can read values of the stack. `code_runs`: they can run code in the instance, and it takes none. `addresses_left_out`: variables that lead outside the stack are left out. `comments_readable`: who can read the comments. `comments_open`: the same, and anybody can open the addresses in them. `history_data_lost`: data is thrown away when a history is rewritten. `build_minutes`: whose minutes the builds use. `forks_allowed` and `forks_not_built`: what becomes of pull requests of other repositories. `in_your_name`: who Flui acts as.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  code: PreviewNoteCode;

  @ApiProperty({ description: 'The same words as in `notes`.' })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  message: string;
}

export class StackPreviewsPlanDto extends PreviewSwitchesDto {
  @ApiProperty({
    type: [PreviewWorkflowChangeDto],
    description: 'What Flui would add to the repositories.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  adds: PreviewWorkflowChangeDto[];

  @ApiProperty({
    type: [PreviewWorkflowChangeDto],
    description: 'What Flui would take out of them.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  takesAway: PreviewWorkflowChangeDto[];

  @ApiProperty({
    type: [CopyBlockedDto],
    description: 'Why saving this would be refused. Empty when it would not.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  blocked: CopyBlockedDto[];

  @ApiProperty({
    type: [CopyPlanVariableDto],
    description:
      'Variables every instance takes from the stack as they are. Whoever can open a pull request in the repository can read them. The value is never here.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  copiedAsIs: CopyPlanVariableDto[];

  @ApiProperty({
    type: [CopyPlanToConfirmDto],
    description:
      'Addresses outside the stack. The instances go without those that are variables.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  toConfirm: CopyPlanToConfirmDto[];

  @ApiProperty({
    type: [CopyPlanNeededDto],
    description:
      'Values the instances go without. `environments.preview` of the flui.yaml can give them one.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  needed: CopyPlanNeededDto[];

  @ApiProperty({ type: [String] })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];

  @ApiProperty({
    type: [PreviewNoteDto],
    description: '`notes` in the same order, each with a code.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  noted: PreviewNoteDto[];

  @ApiProperty({
    type: [PreviewRemovedNowDto],
    nullable: true,
    description:
      'The instances that go away once this is saved, because their pull request is closed already or, when last backups are turned off, because their end has come and nothing else kept them. The data goes with them, but for the databases of those with `backedUp`. Empty when none does. Null when GitHub did not say which: `notes` tells it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  removesNow: PreviewRemovedNowDto[] | null;
}

export class PreviewWorkflowDoneDto {
  @ApiProperty({ example: 'api' })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  component: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The pull request that proposes the change. It counts once somebody merges it.',
  })
  @Sensitivity(Sensitivity.TENANT_IDENTITY, { screenOnly: true })
  pullRequestUrl: string | null;

  @ApiProperty({
    type: [String],
    description:
      'What Flui could not take out of the repository, which it no longer reaches.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  left: string[];
}

export class SavedStackPreviewsDto extends StackPreviewsDto {
  @ApiProperty({
    type: [PreviewWorkflowDoneDto],
    description: 'What was done in the repositories by this request.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  changed: PreviewWorkflowDoneDto[];

  @ApiProperty({
    type: [String],
    description:
      'What to know about the instances there are now, such as those saving this removed at once because their pull request is closed already.',
  })
  @Sensitivity(Sensitivity.ARBITRARY_TEXT)
  notes: string[];

  @ApiProperty({
    type: [PreviewNoteDto],
    description: '`notes` in the same order, each with a code.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  noted: PreviewNoteDto[];

  @ApiProperty({
    type: [PreviewRemovedNowDto],
    nullable: true,
    description:
      'The instances that go away once this is saved, because their pull request is closed already or, when last backups are turned off, because their end has come and nothing else kept them. The data goes with them, but for the databases of those with `backedUp`. Empty when none does. Null when GitHub did not say which: `notes` tells it.',
  })
  @Sensitivity(Sensitivity.PUBLIC)
  removesNow: PreviewRemovedNowDto[] | null;
}
