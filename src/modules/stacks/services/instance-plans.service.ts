import { ConflictException, Injectable } from '@nestjs/common';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import {
  InstanceNetwork,
  closedBecause,
  keptIn,
  opensUnasked,
  sharedThrough,
} from '../core/instance-settings.core';
import type { CopyAnswers, CopyRemap } from '../core/copy-remap.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import { instanceNamespace } from '../core/stack-instance-names.core';
import { networkDto } from '../dto/instance-settings.dto';
import { copyPlanDto, withCopied } from '../dto/stack-copy.dto';
import { answersOf, dependencyChoicesOf } from '../dto/stack-copy-request.dto';
import { withOriginals } from '../core/data-keys.core';
import { DefinitionsService } from '../data/definitions/definitions.service';
import { RealDataCheckService } from '../data/real/real-data-check.service';
import {
  PlanStackInstanceWithDataDto,
  StackInstanceWithDataPlanDto,
  askedKeys,
  realDataPlanDto,
} from '../dto/stack-real-data.dto';
import { PlanStackInstanceDto } from '../dto/stack-instance-request.dto';
import { StackInstancePlanDto } from '../dto/stack-instance-response.dto';
import {
  StackInstanceEntity,
  StackInstanceOrigin,
} from '../entities/stack-instance.entity';
import { REHEARSED_CODE } from '../executor/stack-instances.service';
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
import { PreviewPlaceService } from '../previews/preview-place.service';
import { ShownInstancesService } from './shown-instances.service';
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
import { type CopyNote, noteOf, saidIn } from '../core/copy-notes.core';

/** What asking for a temporary instance would give, and what stands in the way. */
@Injectable()
export class InstancePlansService {
  constructor(
    private readonly work: InstanceWorkRepository,
    private readonly stacks: StacksService,
    private readonly copies: StackCopyService,
    private readonly admission: StackInstanceAdmissionService,
    private readonly access: ApplicationAccessService,
    private readonly pullRequests: PreviewVersionsService,
    private readonly realData: RealDataCheckService,
    private readonly definitions: DefinitionsService,
    private readonly settings: InstanceSettingsService,
    private readonly show: ShownInstancesService,
    private readonly places: PreviewPlaceService,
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
    blocked.push(
      ...would.blocked,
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
    if (pulled && !existing) {
      await this.places.assertReady(clusterId).catch((error) => {
        if (!(error instanceof ConflictException)) throw error;
        const { code } = error.getResponse() as { code: string };
        blocked.push({ code, message: error.message });
      });
    }
    const whole: StackInstancePlanDto = {
      ...plan,
      ...forecast,
      clusterId,
      possible: existing ? !other : plan.possible && !blocked.length,
      ...(existing ? { refused: [] } : {}),
      existingInstanceId: existing?.id ?? null,
      ...saidIn([
        ...(existing && !other
          ? [
              noteOf(
                'exists_already',
                `There is an instance for this key already (${existing.code}): asking gives that one back, and nothing new is made.`,
              ),
            ]
          : []),
        ...(existing ? [] : would.noted),
        ...(asked.notes ?? []).map((words) =>
          noteOf('preview_values_left_out', words),
        ),
        // With data of the original it never reaches what its stack shares.
        ...plan.noted.filter(
          (n) => !withData || n.code !== 'shares_with_original',
        ),
        noteOf(
          'name_code',
          `Every name ends with a code Flui chooses when the instance is made; ${REHEARSED_CODE} stands in for it here.`,
        ),
      ]),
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
    noted: CopyNote[];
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
      const { settings, noted } = await this.settings.resolve(user, request);
      return {
        network: settings?.network ?? network,
        ...shown,
        noted,
        blocked: [],
      };
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      const { code } = error.getResponse() as { code: string };
      const { message } = error;
      return { network, ...shown, noted: [], blocked: [{ code, message }] };
    }
  }

  /** Of a key given to it nothing is on record, and its network is fixed all the same. */
  private async plannedNow(
    instance: StackInstanceEntity,
  ): Promise<
    Pick<StackInstancePlanDto, 'network' | 'signIn' | 'usedByAnybody'>
  > {
    const { network, ...now } = await this.show.settingsNow(instance);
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

  /** GitHub is asked about a pull request only for somebody who may make an instance here. */
  async askedFor(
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
export const withAnswers = (
  commit: CopyAnswers | undefined,
  person: CopyAnswers,
): CopyAnswers => ({
  ...person,
  ...Object.fromEntries(
    Object.entries(commit ?? {}).map(([component, own]) => [
      component,
      { ...own, ...person[component] },
    ]),
  ),
});
