import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { newBackupsWaiting } from '../../action-cycle/copy-target.reader';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { isHalfGone } from '../data/instance-data.core';
import { answersOf, dependencyChoicesOf } from '../dto/stack-copy-request.dto';
import { RealDataAsk, isAllowed } from '../data/real/real-data-check.service';
import {
  CreateStackInstanceWithDataDto,
  PlanRecreateWithDataDto,
  PlanStackInstanceWithDataDto,
  RealDataPlanDto,
  RecreateWithDataDto,
  StackInstanceWithDataPlanDto,
  askedKeys,
  realDataAskOf,
  realDataPlanDto,
} from '../dto/stack-real-data.dto';
import {
  CreateStackInstanceDto,
  PlanStackInstanceDto,
  UpdateStackInstanceDto,
} from '../dto/stack-instance-request.dto';
import {
  CreatedStackInstanceDto,
  StackInstanceDetailDto,
  StackInstanceDto,
  StackInstancePlanDto,
  StackInstanceRemovalPreviewDto,
  WaitingBackupDto,
} from '../dto/stack-instance-response.dto';
import {
  StackInstanceEntity,
  StackInstanceOrigin,
} from '../entities/stack-instance.entity';
import {
  LastBackupPlanService,
  lastBackupFor,
} from '../last-backup/last-backup-plan.service';
import { sleepsPastItsEnd } from '../last-backup/last-backup.core';
import { PreviewLeavingService } from '../last-backup/preview-leaving.service';
import {
  StackInstancesService,
  isStopped,
} from '../executor/stack-instances.service';
import { InstanceRemovalPreviewService } from '../removal/instance-removal-preview.service';
import { InstanceRemovalService } from '../removal/instance-removal.service';
import { isCommitDue } from '../previews/pull-request-look.core';
import { PreviewVersionsService } from '../previews/preview-versions.service';
import { commitOf, pullRequestOf } from '../previews/stack-previews.core';
import { StackEntity } from '../entities/stack.entity';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { instanceNewerCommit } from '../stack-errors';
import { InstanceSleepService } from '../sleep/instance-sleep.service';
import { ShownInstancesService } from './shown-instances.service';
import { InstancePlansService, withAnswers } from './instance-plans.service';
import { StacksService } from './stacks.service';

const WOKEN_FIRST =
  'It is asleep past its end. It is woken first, if there is room for it, and goes once its databases are stored.';

/** Temporary instances as the API gives them: what is asked, put in order, and what is answered. */
@Injectable()
export class StackInstanceRequestsService {
  constructor(
    private readonly instances: StackInstancesService,
    private readonly stacks: StacksService,
    private readonly access: ApplicationAccessService,
    private readonly previews: InstanceRemovalPreviewService,
    private readonly removal: InstanceRemovalService,
    private readonly sleeping: InstanceSleepService,
    @InjectRepository(StackInstanceEntity)
    private readonly rows: Repository<StackInstanceEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly pullRequests: PreviewVersionsService,
    private readonly lastBackups: LastBackupPlanService,
    private readonly leaving: PreviewLeavingService,
    private readonly plans: InstancePlansService,
    private readonly show: ShownInstancesService,
  ) {}

  plan(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: PlanStackInstanceDto,
    via: StackInstanceOrigin['via'] = 'api',
  ): Promise<StackInstancePlanDto> {
    return this.plans.plan(user, projectId, stackId, dto, via);
  }

  /** The same, with the databases of the original: what is in them, what becomes of it, and why it cannot be copied. */
  planWithData(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: PlanStackInstanceWithDataDto,
    via: StackInstanceOrigin['via'] = 'api',
  ): Promise<StackInstanceWithDataPlanDto> {
    return this.plans.planWithData(user, projectId, stackId, dto, via);
  }

  async create(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: CreateStackInstanceDto,
    via: StackInstanceOrigin['via'],
    { realData, keyId }: { realData?: RealDataAsk; keyId?: string } = {},
  ): Promise<CreatedStackInstanceDto> {
    const stack = await this.stacks.get(user, projectId, stackId);
    const clusterId = dto.clusterId ?? stack.clusterId;
    const asked = await this.plans.askedFor(user, stack, dto);
    const { instance, created, notes } = await this.instances.create(user, {
      projectId,
      stackId,
      clusterId,
      origin: {
        via,
        ...(asked.pullRequest ? { pullRequest: asked.pullRequest } : {}),
      },
      originKey: asked.originKey,
      versions: asked.versions,
      dependencyChoices: dependencyChoicesOf(dto.dependencyChoices),
      answers: withAnswers(asked.answers, answersOf(dto.answers)),
      expiresAt: dto.expiresAt,
      network: dto.network,
      signIn: dto.signIn,
      ...(realData ? { realData } : {}),
      definitions: { keyId },
    });
    const [shown] = await this.show.shown([await this.show.named(instance)]);
    return {
      ...shown,
      created,
      notes: created ? [...notes, ...(asked.notes ?? [])] : [],
    };
  }

  createWithData(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: CreateStackInstanceWithDataDto,
    { via, keyId }: { via: StackInstanceOrigin['via']; keyId?: string },
  ): Promise<CreatedStackInstanceDto> {
    return this.create(user, projectId, stackId, dto, via, {
      realData: realDataAskOf(dto, keyId),
      keyId,
    });
  }

  async planDataAgain(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    { dataKeys, databases }: PlanRecreateWithDataDto = {},
  ): Promise<RealDataPlanDto> {
    const { foreseen, confirm } = await this.instances.foreseeFromOriginal(
      user,
      projectId,
      id,
      { dataKeys: askedKeys(dataKeys), databases },
    );
    return realDataPlanDto(foreseen, confirm);
  }

  async recreateWithData(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    dto: RecreateWithDataDto,
    keyId?: string,
  ): Promise<StackInstanceDetailDto> {
    await this.instances.recreateFromOriginal(
      user,
      projectId,
      id,
      realDataAskOf(dto, keyId),
    );
    return this.get(user, projectId, id);
  }

  async list(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    { includeRemoved = false }: { includeRemoved?: boolean } = {},
  ): Promise<StackInstanceDto[]> {
    const stack = await this.stacks.get(user, projectId, stackId);
    if (!stack.saved) return [];
    const found = await this.rows.find({
      where: {
        stackId,
        projectId,
        ...(includeRemoved ? {} : { state: Not(StackInstanceState.REMOVED) }),
      },
      relations: { stack: true },
      order: { createdAt: 'DESC' },
    });
    const readable: StackInstanceEntity[] = [];
    for (const instance of found) {
      if (await this.access.canOnInstance(user, 'read', instance)) {
        readable.push(instance);
      }
    }
    return this.show.shown(readable);
  }

  async get(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<StackInstanceDetailDto> {
    const { instance, attempt, components, data } = await this.instances.get(
      user,
      projectId,
      id,
    );
    const [shown] = await this.show.shown([await this.show.named(instance)]);
    const newBackups = await this.newBackupsFor(user, instance);
    return { ...shown, attempt, components, data, newBackups };
  }

  /** Only to whoever may copy that data: nobody else is told that they are there. */
  private async newBackupsFor(
    user: AuthenticatedUser,
    { id, state, realData, projectId, clusterId }: StackInstanceEntity,
  ): Promise<WaitingBackupDto[]> {
    if (!realData || !isStopped(state)) return [];
    const to = { projectId, clusterId, instance: {} };
    const shown: WaitingBackupDto[] = [];
    const waiting = await newBackupsWaiting(this.rows.manager, id);
    for (const { applicationId, ...backup } of waiting) {
      const source =
        applicationId &&
        (await this.applications.findOne({
          where: { id: applicationId, deletedAt: IsNull() },
        }));
      if (
        source &&
        (await isAllowed(this.access.assertCanCopyData(user, [source], to)))
      ) {
        shown.push(backup);
      }
    }
    return shown;
  }

  async update(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    { versions, expiresAt, dataChecked, saveData }: UpdateStackInstanceDto,
  ): Promise<StackInstanceDetailDto> {
    if (Boolean(versions) === Boolean(expiresAt)) {
      throw new BadRequestException(
        'Give either new versions or a new end, one at a time.',
      );
    }
    if (expiresAt && (dataChecked || saveData)) {
      throw new BadRequestException(
        '`dataChecked` and `saveData` go with new versions, not with a new end.',
      );
    }
    if (expiresAt) {
      await this.instances.extend(user, projectId, id, expiresAt);
    } else {
      const { instance } = await this.instances.get(user, projectId, id);
      const asked = await this.pullRequests.of(instance.stackId, versions);
      await this.instances.update(user, projectId, id, asked.versions, {
        dataChecked,
        saveData,
      });
    }
    return this.get(user, projectId, id);
  }

  async retry(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    dataChecked?: boolean,
  ): Promise<StackInstanceDetailDto> {
    if (dataChecked) await this.assertNothingNewer(user, projectId, id);
    await this.instances.retry(user, projectId, id, { dataChecked });
    return this.get(user, projectId, id);
  }

  private async assertNothingNewer(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<void> {
    const { instance } = await this.instances.get(user, projectId, id);
    const { stackId, originKey } = instance;
    const pullRequest = pullRequestOf(originKey ?? '');
    if (!pullRequest || !stackId) return;
    const { manager } = this.rows;
    const row = await manager.findOne(StackPullRequestEntity, {
      where: { stackId, ...pullRequest },
    });
    if (!row || row.headSha === commitOf(instance, row.number)) return;
    const stack = await manager.findOne(StackEntity, {
      where: { id: stackId },
    });
    if (!isCommitDue(row, stack?.previews, instance)) return;
    // Trying again is what makes such data whole, and no commit gets there before.
    const { data } = await manager.findOne(StackInstanceEntity, {
      where: { id },
      select: { id: true, data: true },
    });
    if (!isHalfGone(data)) throw instanceNewerCommit(row.number, row.headSha);
  }

  async recreateData(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<StackInstanceDetailDto> {
    await this.instances.recreateData(user, projectId, id);
    return this.get(user, projectId, id);
  }

  async restoreSavedData(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<StackInstanceDetailDto> {
    await this.instances.restoreSavedData(user, projectId, id);
    return this.get(user, projectId, id);
  }

  async sleep(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<StackInstanceDetailDto> {
    await this.sleeping.sleep(user, projectId, id);
    return this.get(user, projectId, id);
  }

  async wake(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<StackInstanceDetailDto> {
    await this.sleeping.wake(user, projectId, id);
    return this.get(user, projectId, id);
  }

  /** Answers without what a reader would see: whoever asked for it may remove it and no more. */
  async remove(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    asked: { lastBackup?: boolean; keyId?: string } = {},
  ): Promise<StackInstanceDto> {
    const instance = await this.instances.remove(user, projectId, id, asked);
    if (asked.lastBackup) await this.leaving.wakeAgain(id);
    const [shown] = await this.show.shown([await this.show.named(instance)]);
    return shown;
  }

  async removalPreview(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
    keyId?: string,
  ): Promise<StackInstanceRemovalPreviewDto> {
    const { instance } = await this.instances.get(user, projectId, id);
    const { volumes, ...found } = await this.previews.preview(instance);
    const { of, whyNot, notKept, keptUntil } = await this.lastBackups.plan(
      instance,
      lastBackupFor(user, keyId),
    );
    const wakes = whyNot?.kind === 'asleep' && sleepsPastItsEnd(instance);
    return {
      ...found,
      lastBackup: {
        possible: !whyNot || wakes,
        reason: wakes ? WOKEN_FIRST : (whyNot?.reason ?? null),
        databases: of.map(({ name, destination }) => ({ name, destination })),
        notKept,
        keptUntil,
      },
      volumes: volumes.map(({ name, applicationName, sizeLabel }) => ({
        name,
        applicationName,
        sizeLabel,
      })),
    };
  }

  async abandon(
    user: AuthenticatedUser,
    projectId: string,
    id: string,
  ): Promise<StackInstanceDto> {
    await this.instances.get(user, projectId, id);
    const instance = await this.removal.abandon(id, user);
    const [shown] = await this.show.shown([await this.show.named(instance)]);
    return shown;
  }
}
