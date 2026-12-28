import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { newBackupsWaiting } from '../../action-cycle/copy-target.reader';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { instanceTitle } from '../core/instance-removal.core';
import { InstanceRoutesService } from '../addresses/instance-routes.service';
import type { InstanceLimits } from '../core/instance-limits.core';
import {
  InstanceNetwork,
  closedBecause,
  keptIn,
  networkNow,
  opensToAnybody,
  opensUnasked,
  realDataNeverCame,
  sharedThrough,
  usedByAnybody,
} from '../core/instance-settings.core';
import type { CopyAnswers, CopyRemap } from '../core/copy-remap.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { waitsForRoom } from '../core/instance-room.core';
import { instanceNamespace } from '../core/stack-instance-names.core';
import {
  StackInstanceState,
  isWanted,
} from '../core/stack-instance-state.core';
import { networkDto } from '../dto/instance-settings.dto';
import { copyPlanDto, withCopied } from '../dto/stack-copy.dto';
import { answersOf, dependencyChoicesOf } from '../dto/stack-copy-request.dto';
import { withOriginals } from '../core/data-keys.core';
import { DefinitionsService } from '../data/definitions/definitions.service';
import {
  RealDataAsk,
  RealDataCheckService,
  isAllowed,
} from '../data/real/real-data-check.service';
import { realDataView } from '../data/real/real-data.core';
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
import {
  LastBackupView,
  lastBackupView,
} from '../last-backup/last-backup-view';
import {
  isWantedBackup,
  sleepsPastItsEnd,
} from '../last-backup/last-backup.core';
import { PreviewLeavingService } from '../last-backup/preview-leaving.service';
import {
  REHEARSED_CODE,
  StackInstancesService,
  isStopped,
} from '../executor/stack-instances.service';
import { InstanceRemovalPreviewService } from '../removal/instance-removal-preview.service';
import { InstanceRemovalService } from '../removal/instance-removal.service';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import {
  STACK_INSTANCE_NOT_BUILT_CODE,
  STACK_INSTANCE_REAL_DATA_CODE,
  notBuilt,
  notWhatIsAsked,
} from '../stack-errors';
import {
  AskedVersions,
  PreviewVersionsService,
} from '../previews/preview-versions.service';
import { leavingEarlier } from '../previews/leaving-earlier';
import { fallsAsleepAt } from '../sleep/instance-sleep.core';
import { InstanceSleepService } from '../sleep/instance-sleep.service';
import {
  InstanceSettingsService,
  SettingsRequest,
  madeOtherwise,
} from './instance-settings.service';
import { StackCopyService } from './stack-copy.service';
import {
  StackInstanceAdmissionService,
  isOfFork,
} from './stack-instance-admission.service';
import { StacksService } from './stacks.service';

const HOUR = 3_600_000;

const WOKEN_FIRST =
  'It is asleep past its end. It is woken first, if there is room for it, and goes once its databases are stored.';

/** Temporary instances as the API gives them: what is asked, put in order, and what is answered. */
@Injectable()
export class StackInstanceRequestsService {
  constructor(
    private readonly instances: StackInstancesService,
    private readonly work: InstanceWorkRepository,
    private readonly stacks: StacksService,
    private readonly copies: StackCopyService,
    private readonly routes: InstanceRoutesService,
    private readonly admission: StackInstanceAdmissionService,
    private readonly access: ApplicationAccessService,
    private readonly previews: InstanceRemovalPreviewService,
    private readonly removal: InstanceRemovalService,
    private readonly sleeping: InstanceSleepService,
    @InjectRepository(StackInstanceEntity)
    private readonly rows: Repository<StackInstanceEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly pullRequests: PreviewVersionsService,
    private readonly realData: RealDataCheckService,
    private readonly data: StackInstancesRepository,
    private readonly definitions: DefinitionsService,
    private readonly settings: InstanceSettingsService,
    private readonly lastBackups: LastBackupPlanService,
    private readonly leaving: PreviewLeavingService,
  ) {}

  async plan(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: PlanStackInstanceDto,
    via: StackInstanceOrigin['via'] = 'api',
  ): Promise<StackInstancePlanDto> {
    return (await this.planned(user, projectId, stackId, dto, { via })).plan;
  }

  /** The same, with the databases of the original: what is in them, what becomes of it, and why it cannot be copied. */
  async planWithData(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: PlanStackInstanceWithDataDto,
    via: StackInstanceOrigin['via'] = 'api',
  ): Promise<StackInstanceWithDataPlanDto> {
    const { plan, snapshot, remap } = await this.planned(
      user,
      projectId,
      stackId,
      dto,
      { via, withData: true },
    );
    const foreseen = await this.realData.foresee(
      user,
      {
        snapshot,
        versions: remap.components.flatMap((c) => c.version ?? []),
        projectId,
        clusterId: plan.clusterId,
        dependencyChoices: dto.dependencyChoices,
      },
      { dataKeys: askedKeys(dto.dataKeys), databases: dto.databases },
    );
    return {
      ...plan,
      creates: withCopied(plan.creates, foreseen),
      possible:
        plan.possible &&
        (!!plan.existingInstanceId || !foreseen.refused.length),
      closedNetwork: true,
      realData: realDataPlanDto(foreseen, snapshot.source.name),
    };
  }

  private async planned(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: PlanStackInstanceWithDataDto,
    /** An agent is refused what a person is not, and is told so before. */
    {
      via,
      withData = false,
    }: { via: StackInstanceOrigin['via']; withData?: boolean },
  ): Promise<{
    plan: StackInstancePlanDto;
    snapshot: StackSnapshot;
    remap: CopyRemap;
  }> {
    const stack = await this.stacks.get(user, projectId, stackId);
    const clusterId = dto.clusterId ?? stack.clusterId;
    const asked = await this.askedFor(user, stack, dto);
    const { snapshot, remap } = await this.foresee(user, dto, asked, {
      projectId,
      stackId,
      slug: stack.slug,
      clusterId,
    });
    const plan = copyPlanDto(
      snapshot,
      remap,
      await this.definitions.withheld(user, snapshot, { projectId, clusterId }),
    );
    const fork = !!asked.pullRequest?.fork;
    const would = await this.settingsOf(user, {
      clusterId,
      asked: { network: dto.network, signIn: dto.signIn },
      defaults: stack.instanceDefaults,
      via,
      realData: withData,
      fork,
      carriesKeys: remap.carriesSourceKeys,
      shares: sharedThrough(
        remap.shared,
        dependencyChoicesOf(dto.dependencyChoices),
      ),
    });
    const { need, blocked, ...forecast } = await this.admission.foresee({
      stackId,
      clusterId,
      expiresAt: dto.expiresAt,
      fork,
      signIn: would.signIn,
    });
    blocked.push(...would.blocked);
    blocked.push(
      ...plan.creates
        .filter((c) => c.toBuild)
        .map((c) => ({
          code: STACK_INSTANCE_NOT_BUILT_CODE,
          message: notBuilt(c.name, { from: c.from, ref: c.version }).message,
        })),
    );
    const existing = await this.existingFor(user, stackId, asked.originKey);
    const other = existing && whyNot(existing, withData, dto);
    const pulled = dto.versions?.some((v) => v.from === 'pull_request');
    const whole: StackInstancePlanDto = {
      ...plan,
      ...forecast,
      clusterId,
      possible: existing ? !other : plan.possible && !blocked.length,
      ...(existing ? { refused: [] } : {}),
      existingInstanceId: existing?.id ?? null,
      notes: [
        ...(existing && !other
          ? [
              `There is an instance for this key already (${existing.code}): asking gives that one back, and nothing new is made.`,
            ]
          : []),
        ...(existing ? [] : would.notes),
        ...(asked.notes ?? []),
        ...plan.notes,
        `Every name ends with a code Flui chooses when the instance is made; ${REHEARSED_CODE} stands in for it here.`,
      ],
      need: {
        cpuMillicores: need.cpuMillicores,
        memoryMi: need.peakMemoryMi,
        storageMi: need.storageMi,
      },
      blocked: existing ? [other].filter(Boolean) : blocked,
      ...(existing
        ? await this.plannedNow(existing)
        : {
            network: {
              ...networkDto(
                would.network ?? { mode: pulled ? 'closed' : 'open' },
                { withOriginal: withData || fork },
              ),
              closedBecause: closedBecause({
                realData: withData,
                fork,
                carriesKeys: remap.carriesSourceKeys,
              }),
            },
            signIn: would.signIn,
            usedByAnybody: would.usedByAnybody,
          }),
    };
    return { plan: whole, snapshot, remap };
  }

  /** What it would be made with. A refusal is one of the plan's, and what it is about is shown as it was asked. */
  private async settingsOf(
    user: AuthenticatedUser,
    request: SettingsRequest,
  ): Promise<{
    network: InstanceNetwork | undefined;
    signIn: boolean;
    usedByAnybody: string[];
    notes: string[];
    blocked: Array<{ code: string; message: string }>;
  }> {
    const { asked, defaults } = request;
    const kept = !!keptIn(request);
    const network = kept
      ? { mode: 'closed' as const }
      : (asked.network ?? defaults?.network);
    const signIn =
      kept || (asked.signIn ?? !opensUnasked(defaults, request.shares));
    const shown = { signIn, usedByAnybody: signIn ? [] : request.shares };
    try {
      const { settings, notes } = await this.settings.resolve(user, request);
      return {
        network: settings?.network ?? network,
        ...shown,
        notes,
        blocked: [],
      };
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      const { code } = error.getResponse() as { code: string };
      const { message } = error;
      return { network, ...shown, notes: [], blocked: [{ code, message }] };
    }
  }

  /** Of a key given to it nothing is on record, and its network is fixed all the same. */
  private async plannedNow(
    instance: StackInstanceEntity,
  ): Promise<
    Pick<StackInstancePlanDto, 'network' | 'signIn' | 'usedByAnybody'>
  > {
    const { network, ...now } = await this.settingsNow(instance);
    const why = closedBecause({
      realData: !!instance.realData,
      fork: isOfFork(instance.origin),
      carriesKeys: false,
    });
    return {
      ...now,
      network: {
        ...network,
        closedBecause: network.mode === 'closed' ? why : null,
      },
    };
  }

  private async settingsNow(
    instance: StackInstanceEntity,
  ): Promise<Pick<StackInstanceDto, 'network' | 'signIn' | 'usedByAnybody'>> {
    const { id, realData, origin } = instance;
    const neverCame =
      !!realData && realDataNeverCame(realData, await this.data.dataOf(id));
    return {
      network: networkDto(networkNow(instance, neverCame), {
        withOriginal: (!!realData && !neverCame) || !!origin?.pullRequest?.fork,
      }),
      signIn: !opensToAnybody(instance),
      usedByAnybody: usedByAnybody(instance),
    };
  }

  private async existingFor(
    user: AuthenticatedUser,
    stackId: string,
    originKey: string | undefined,
  ): Promise<StackInstanceEntity | null> {
    const known = originKey && (await this.work.byOrigin(stackId, originKey));
    return known && (await this.access.canOnInstance(user, 'read', known))
      ? known
      : null;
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
    const asked = await this.askedFor(user, stack, dto);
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
    const [shown] = await this.shown([await this.named(instance)]);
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
    return this.shown(readable);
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
    const [shown] = await this.shown([await this.named(instance)]);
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
    await this.instances.retry(user, projectId, id, { dataChecked });
    return this.get(user, projectId, id);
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
    const [shown] = await this.shown([await this.named(instance)]);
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
    const [shown] = await this.shown([await this.named(instance)]);
    return shown;
  }

  /** GitHub is asked about a pull request only for somebody who may make an instance here. */
  private async askedFor(
    user: AuthenticatedUser,
    stack: { id: string; projectId: string; clusterId: string },
    dto: PlanStackInstanceDto,
  ): Promise<AskedVersions> {
    if (dto.versions?.some((v) => v.from === 'pull_request')) {
      await this.access.assertCanOnInstance(user, 'create', {
        projectId: stack.projectId,
        clusterId: dto.clusterId ?? stack.clusterId,
        requestedBy: ownerUserIdFor(user.userId),
      });
      await this.copies.openForCopy(user, stack.projectId, stack.id);
    }
    return this.pullRequests.ofNew(stack.id, dto.versions, dto.originKey);
  }

  private foresee(
    user: AuthenticatedUser,
    dto: PlanStackInstanceWithDataDto,
    asked: AskedVersions,
    place: {
      projectId: string;
      stackId: string;
      slug: string;
      clusterId: string;
    },
  ) {
    const { projectId, stackId, slug, clusterId } = place;
    const carries = askedKeys(dto.dataKeys).filter((k) => k.use === 'original');
    return this.copies.foresee(user, projectId, stackId, {
      destination: {
        kind: 'instance',
        code: REHEARSED_CODE,
        namespace: instanceNamespace(slug, REHEARSED_CODE),
        clusterId,
        projectId,
        dependencyChoices: dto.dependencyChoices,
      },
      versions: asked.versions,
      answers: withOriginals(
        withAnswers(asked.answers, answersOf(dto.answers)),
        carries,
      ),
      originKey: asked.originKey,
      carries,
    });
  }

  /** With the name of its stack, which a row read alone does not have. */
  private async named(
    instance: StackInstanceEntity,
  ): Promise<StackInstanceEntity> {
    const row = await this.rows.findOne({
      where: { id: instance.id },
      relations: { stack: true },
    });
    return row ?? instance;
  }

  private async shown(
    rows: StackInstanceEntity[],
  ): Promise<StackInstanceDto[]> {
    if (!rows.length) return [];
    const members = await this.applications.find({
      where: {
        stackInstanceId: In(rows.map((i) => i.id)),
        deletedAt: IsNull(),
      },
      select: { id: true, status: true, stackInstanceId: true },
    });
    const real = await this.realDataOf(rows);
    const last = await this.lastBackupsOf(rows);
    const published = await this.routes.published(rows.map((i) => i.id));
    const leaving = await leavingEarlier(this.rows.manager, rows);
    const settings = new Map<
      string,
      Pick<StackInstanceDto, 'network' | 'signIn' | 'usedByAnybody'>
    >();
    for (const row of rows) settings.set(row.id, await this.settingsNow(row));
    const limits = new Map<string, InstanceLimits>();
    const keyOf = ({ projectId, origin }: StackInstanceEntity) =>
      `${projectId} ${isOfFork(origin)}`;
    for (const row of rows) {
      if (!row.projectId || limits.has(keyOf(row))) continue;
      limits.set(
        keyOf(row),
        await this.admission.limitsOf(
          this.rows.manager,
          row.projectId,
          isOfFork(row.origin),
        ),
      );
    }
    return rows.map((instance) => {
      const { createdAt, state, projectId, origin, asleep } = instance;
      const own = isWanted(state) ? limits.get(keyOf(instance)) : undefined;
      const life = own && own.maxHours * HOUR;
      return {
        id: instance.id,
        name: instanceTitle(instance),
        code: instance.code,
        stackId: instance.stackId,
        projectId,
        clusterId: instance.clusterId,
        state,
        asleep:
          asleep && isWanted(state)
            ? { since: asleep.since, by: asleep.by, stopped: !!asleep.down }
            : null,
        fallsAsleepAt: fallsAsleepAt(instance, own?.sleepAfterHours ?? null),
        waitingForRoom: waitsForRoom(
          instance,
          members.filter((m) => m.stackInstanceId === instance.id),
        ),
        lastError: instance.lastError,
        addresses: this.addressesOf(instance, published),
        origin: {
          via: origin.via,
          pullRequest: origin.pullRequest
            ? { ...origin.pullRequest, fork: !!origin.pullRequest.fork }
            : null,
        },
        originKey:
          instance.originKey === instance.code ? null : instance.originKey,
        requestedBy: instance.requestedBy,
        versions: instance.versions.map(
          ({ component, from, ref, commit, image }) => ({
            component,
            from,
            ref,
            commit: commit ?? null,
            digest: image?.digest ?? null,
          }),
        ),
        ...settings.get(instance.id),
        createdAt,
        expiresAt: instance.expiresAt,
        goesAwayAt: leaving.get(instance.id) ?? instance.expiresAt,
        realData: real.get(instance.id) ?? null,
        latestExpiry: life ? new Date(createdAt.getTime() + life) : null,
        removalAskedAt: instance.cleaningSince,
        removedAt: instance.removedAt,
        remains: instance.remains.map((r) => ({
          kind: r.kind,
          name: r.name,
          where: r.where ?? null,
          reason: r.reason ?? null,
          leftToYou: !!r.notOurs || !!r.outside,
        })),
        lastBackup: last.get(instance.id) ?? null,
      };
    });
  }

  private async lastBackupsOf(
    rows: StackInstanceEntity[],
  ): Promise<Map<string, LastBackupView>> {
    const found = new Map<string, LastBackupView>();
    for (const row of rows) {
      if (!isWantedBackup(row.dataWanted?.lastBackup) && !row.asleep) continue;
      const data = isWanted(row.state) ? null : await this.data.dataOf(row.id);
      const view = lastBackupView(row, data);
      if (view) found.set(row.id, view);
    }
    return found;
  }

  private async realDataOf(
    rows: StackInstanceEntity[],
  ): Promise<Map<string, StackInstanceDto['realData']>> {
    const found = new Map<string, StackInstanceDto['realData']>();
    for (const { id, realData, state } of rows) {
      if (!realData) continue;
      const removed = state === StackInstanceState.REMOVED;
      const data = removed ? null : await this.data.dataOf(id);
      const members = await this.applications.find({
        where: { stackInstanceId: id },
        select: { id: true, componentName: true },
      });
      const nameOf = (of: string) =>
        members.find((a) => a.id === of)?.componentName ?? 'database';
      const view = realDataView(realData, data, nameOf);
      found.set(id, removed ? { ...view, state: 'gone', saved: false } : view);
    }
    return found;
  }

  /** Null while they are not given yet, or nothing answers at them. */
  private addressesOf(
    { id, addresses, state }: StackInstanceEntity,
    published: Map<string, StackInstanceDto['addresses']>,
  ): StackInstanceDto['addresses'] {
    const found = published.get(id) ?? [];
    const expected = !addresses || Object.keys(addresses).length > 0;
    return !found.length && expected && isWanted(state) ? null : found;
  }
}

/** Why the one there is already is not given back, as its refusal says it. */
function whyNot(
  existing: StackInstanceEntity,
  withData: boolean,
  { network, signIn }: PlanStackInstanceDto,
): { code: string; message: string } | null {
  const message = notWhatIsAsked(existing, withData);
  return message
    ? { code: STACK_INSTANCE_REAL_DATA_CODE, message }
    : madeOtherwise(existing, { network, signIn });
}

/** What the person says comes before what the commit does. */
const withAnswers = (
  commit: CopyAnswers = {},
  person: CopyAnswers,
): CopyAnswers => ({
  ...person,
  ...Object.fromEntries(
    Object.entries(commit).map(([component, own]) => [
      component,
      { ...own, ...person[component] },
    ]),
  ),
});
