import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  ApplicationAccessService,
  InstanceAct,
} from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { PreviewPullRequestsService } from '../../preview-builds/services/preview-pull-requests.service';
import type { CopyRemap } from '../core/copy-remap.core';
import type { SetStackPreviewsDto } from '../dto/preview-settings.dto';
import type { StackDetailResponseDto } from '../dto/stack-response.dto';
import { StackEntity } from '../entities/stack.entity';
import { LastBackupPlanService } from '../last-backup/last-backup-plan.service';
import { StackInstanceAdmissionService } from '../services/stack-instance-admission.service';
import { StacksService } from '../services/stacks.service';
import {
  LAST_BACKUP_NOT_POSSIBLE_CODE,
  STACK_CHANGING_CODE,
  STACK_INSTANCE_TOO_LONG_CODE,
  stackConflict,
} from '../stack-errors';
import { AffectedPreviewsService, Gone } from './affected-previews.service';
import { PreviewCopiesService } from './preview-copies.service';
import {
  noLastBackupNote,
  notCheckedNote,
  openedNote,
} from './preview-notes.core';
import { PreviewPersonService } from './preview-person.service';
import { PreviewPlaceService } from './preview-place.service';
import { LAST_BACKUPS_MEAN } from './preview-removals.core';
import {
  Component,
  codeOf,
  named,
  notSetUp,
  settingsFrom,
  sharedOf,
} from './preview-settings.core';
import { ShownPreviewsService } from './shown-previews.service';
import { StackPreviewSettings, isOn } from './stack-previews.core';

export interface Asked extends Gone {
  next: StackPreviewSettings;
  setUp: Component[];
  takeAway: Component[];
  problems: ConflictException[];
  /** What an instance would be as the stack is now. Null when none is made, or it cannot be. */
  copy: CopyRemap | null;
}

/** Where what is found goes: a conflict to `note`, which throws any other error. */
interface Notes extends Pick<Gone, 'noted'> {
  note: (error: unknown) => void;
}

const actsOf = (next: StackPreviewSettings): InstanceAct[] => [
  ...(next.create || next.recreate ? (['create'] as const) : []),
  ...(next.update ? (['update'] as const) : []),
  ...(next.remove ? (['delete'] as const) : []),
];

/** Reads what settings ask for: what they would be, what they would do, and all that stands in the way. Changes nothing. */
@Injectable()
export class AskedPreviewsService {
  constructor(
    @InjectRepository(StackEntity)
    private readonly rows: Repository<StackEntity>,
    private readonly stacks: StacksService,
    private readonly access: ApplicationAccessService,
    private readonly people: PreviewPersonService,
    private readonly admission: StackInstanceAdmissionService,
    private readonly places: PreviewPlaceService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly copies: PreviewCopiesService,
    private readonly lastBackups: LastBackupPlanService,
    private readonly shown: ShownPreviewsService,
    private readonly affected: AffectedPreviewsService,
  ) {}

  async asked(
    user: AuthenticatedUser,
    view: StackDetailResponseDto,
    stack: StackEntity,
    dto: SetStackPreviewsDto,
  ): Promise<Asked> {
    if (!(await this.stacks.changeable(user, stack.projectId, stack.id))) {
      throw new ForbiddenException('You are not allowed to change this stack.');
    }
    if (dto.removeAfterHours && !dto.remove) {
      throw new BadRequestException(
        '`removeAfterHours` says when `remove` does it, so it goes with `remove` turned on.',
      );
    }
    const components = await this.shown.componentsOf(view);
    const { setUp, takeAway } = await this.chosen(user, dto, components);
    const next = settingsFrom(dto, stack.previews);
    const followed = await this.pullRequests.repositoriesOf(
      components.filter((c) => !takeAway.includes(c)).map(({ app }) => app.id),
    );
    const noted = await this.affected.leftBehind(stack, followed, setUp);
    const gone = await this.affected.goneAtOnce(
      user,
      stack,
      next,
      followed,
      setUp,
    );
    noted.push(...gone.noted);
    if (!isOn(next)) {
      return {
        next,
        setUp,
        takeAway,
        problems: [],
        noted,
        removesNow: gone.removesNow,
        copy: null,
      };
    }

    const makes = next.create || next.recreate;
    const clusterId = next.clusterId ?? stack.clusterId;
    const problems: ConflictException[] = [];
    const note = (error: unknown) => {
      if (!(error instanceof ConflictException)) throw error;
      problems.push(error);
    };
    try {
      next.by = await this.people.person(user, stack, clusterId, actsOf(next));
    } catch (error) {
      note(error);
    }
    if (next.create) {
      next.since = stack.previews?.create
        ? stack.previews.since
        : new Date().toISOString();
    }
    if (next.hours) await this.assertHours(stack, next.hours).catch(note);
    if (next.lastBackup) {
      const isAsked = !!dto.lastBackup;
      await this.lookAtLastBackup(user, stack, next, { isAsked, note, noted });
    }
    if (makes) await this.places.assertReady(clusterId).catch(note);
    if (makes || next.update) {
      const ready = await this.isAnyReady(components, takeAway);
      if (!ready && !setUp.length) note(notSetUp());
    }
    const copy = makes
      ? await this.rehearsed(user, stack, clusterId, { note, noted })
      : null;
    if (makes && stack.instanceDefaults?.signIn === false) {
      noted.push(openedNote(sharedOf(copy)));
    }
    const { removesNow } = gone;
    return { next, setUp, takeAway, problems, noted, removesNow, copy };
  }

  private async lookAtLastBackup(
    user: AuthenticatedUser,
    stack: StackEntity,
    next: StackPreviewSettings,
    { isAsked, note, noted }: Notes & { isAsked: boolean },
  ): Promise<void> {
    const why = await this.lastBackups.whyNotOf(stack.id, {
      user,
      by: next.by ?? ownerUserIdFor(user.userId),
    });
    if (why && isAsked) {
      note(stackConflict(LAST_BACKUP_NOT_POSSIBLE_CODE, why));
    } else if (why) {
      noted.push(noLastBackupNote(why));
    }
    noted.push(LAST_BACKUPS_MEAN);
  }

  /** What an instance would be, or null with what stands in the way of saying it. */
  private async rehearsed(
    user: AuthenticatedUser,
    { id: stackId, projectId, slug }: StackEntity,
    clusterId: string,
    { note, noted }: Notes,
  ): Promise<CopyRemap | null> {
    try {
      return await this.copies.rehearse(user, {
        projectId,
        stackId,
        slug,
        clusterId,
      });
    } catch (error) {
      if (codeOf(error) !== STACK_CHANGING_CODE) note(error);
      else noted.push(notCheckedNote((error as Error).message));
      return null;
    }
  }

  private async chosen(
    user: AuthenticatedUser,
    dto: SetStackPreviewsDto,
    components: Component[],
  ): Promise<Pick<Asked, 'setUp' | 'takeAway'>> {
    const setUp = named(dto.setUp, components);
    const takeAway = named(dto.takeAway, components);
    if (setUp.some((c) => takeAway.includes(c))) {
      throw new BadRequestException(
        'A component is either set up or taken away, not both.',
      );
    }
    for (const { app } of [...setUp, ...takeAway]) {
      await this.access.assertCan(user, IAM_PERMISSION.APP_DEPLOY, app);
    }
    return { setUp, takeAway };
  }

  private async assertHours(
    { projectId }: StackEntity,
    hours: number,
  ): Promise<void> {
    const { maxHours } = await this.admission.limitsOf(
      this.rows.manager,
      projectId,
    );
    if (hours > maxHours) {
      throw stackConflict(
        STACK_INSTANCE_TOO_LONG_CODE,
        `A temporary instance lives at most ${maxHours} hours here. Choose fewer.`,
      );
    }
  }

  private async isAnyReady(
    components: Component[],
    takeAway: Component[],
  ): Promise<boolean> {
    const known = await this.pullRequests.repositoriesOf(
      components.map(({ app }) => app.id),
    );
    return known
      .flatMap((r) => r.applicationIds)
      .some((id) => !takeAway.some(({ app }) => app.id === id));
  }
}
