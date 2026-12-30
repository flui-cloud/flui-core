import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { withAdvisoryLock } from '../../common/leadership/advisory-lock';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { parseStackManifest } from '../core/stack-manifest.core';
import {
  ImportStackDto,
  StackImportAction,
  StackImportResponseDto,
  StackManifestResponseDto,
} from '../dto/stack-manifest.dto';
import { StackEntity, StackOrigin } from '../entities/stack.entity';
import {
  STACK_IMPORT_RUNNING_CODE,
  projectNotFound,
  stackConflict,
} from '../stack-errors';
import {
  type ImportRequest,
  type Step,
  assertNothingBlocks,
  chosenDependencies,
  givenValues,
  toResponse,
} from './stack-import-plan';
import { StackExportService } from './stack-export.service';
import { StackImportPlannerService } from './stack-import-planner.service';
import { StackMembershipService, importLock } from './stack-membership.service';
import { reasonOf } from './stack-source';

const ROOM_NOT_SUMMED =
  'Room on the cluster is checked for each application on its own, not for all of them together.';

/** A stack as a file, and a file as a stack. */
@Injectable()
export class StackManifestService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(ProjectEntity)
    private readonly projects: Repository<ProjectEntity>,
    private readonly access: ApplicationAccessService,
    private readonly membership: StackMembershipService,
    private readonly exports: StackExportService,
    private readonly planner: StackImportPlannerService,
  ) {}

  export(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ): Promise<StackManifestResponseDto> {
    return this.exports.export(user, projectId, stackId);
  }

  async import(
    user: AuthenticatedUser,
    projectId: string,
    dto: ImportStackDto,
  ): Promise<StackImportResponseDto> {
    if (await this.access.isSandboxGuest(user)) {
      throw new ForbiddenException('A trial area cannot import a stack.');
    }
    const place = { projectId, clusterId: dto.clusterId };
    await this.access.assertCanInProject(
      user,
      IAM_PERMISSION.APP_CREATE,
      place,
    );
    await this.access.assertCanInProject(user, IAM_PERMISSION.APP_WRITE, place);
    await this.access.assertCanCreate(user, place);
    const project = await this.projects.findOne({ where: { id: projectId } });
    if (!project) throw projectNotFound(projectId);
    const manifest = parseStackManifest(dto.manifest);
    const request: ImportRequest = {
      manifest,
      project,
      target: {
        user,
        ...place,
        allowMasterPlacement: dto.allowMasterPlacement === true,
      },
      given: givenValues(manifest, dto.values),
      chosen: chosenDependencies(manifest, dto.sharedDependencies),
    };
    if (dto.planOnly) {
      const plan = await this.planner.plan(request);
      if (plan.steps.filter((s) => s.planned.create).length > 1) {
        plan.notes.push(ROOM_NOT_SUMMED);
      }
      return toResponse(request, plan);
    }
    const held = await withAdvisoryLock(this.db, importLock(projectId), () =>
      this.run(request),
    );
    if (!('result' in held)) {
      throw stackConflict(
        STACK_IMPORT_RUNNING_CODE,
        'Another import is running in this project. Try again when it is over.',
      );
    }
    return held.result;
  }

  private async run(request: ImportRequest): Promise<StackImportResponseDto> {
    const { manifest, project, target } = request;
    const plan = await this.planner.plan(request);
    assertNothingBlocks(plan);
    const sharedDependencies = plan.dependencies.map((d) => d.row!);
    const stack =
      plan.stack ??
      (await this.membership.create({
        project,
        clusterId: target.clusterId,
        name: manifest.metadata.name,
        origin: StackOrigin.MANIFEST,
        createdBy: ownerUserIdFor(target.user.userId),
        components: [],
        sharedDependencies,
      }));
    plan.stack = stack;
    const present = plan.steps.filter(
      (s) => !s.member && s.planned.action === StackImportAction.EXISTS,
    );
    const join = (components: Array<{ applicationId: string; name: string }>) =>
      this.membership.join({ stackId: stack.id, project, components });
    await this.membership.join({
      stackId: stack.id,
      project,
      sharedDependencies,
      components: present.map((s) => ({
        applicationId: s.planned.application!.id,
        name: s.component.name,
      })),
      allowed:
        plan.allowed &&
        new Set([
          ...plan.allowed,
          ...present.map((s) => s.planned.application!.id),
        ]),
    });

    // The catalog first: the applications from the repositories usually need it.
    const toCreate = plan.steps.filter((s) => s.planned.create);
    for (const step of [
      ...toCreate.filter((s) => s.component.catalog),
      ...toCreate.filter((s) => s.component.repository),
    ]) {
      await this.create(request, stack, step, join);
    }
    for (const step of plan.steps) {
      const { partOf, name } = step.component;
      if (!partOf) continue;
      const owner = plan.steps.find(
        (s) => s.component.name === partOf.component,
      )!.planned.application;
      const app =
        owner && (await this.planner.serviceApp(owner.id, partOf.service));
      try {
        if (!app) throw new Error(`"${partOf.component}" did not bring it up.`);
        await join([{ applicationId: app.id, name }]);
        step.planned.application = app;
      } catch (error) {
        step.planned.action = StackImportAction.FAILED;
        step.planned.message = reasonOf(error);
      }
    }
    return toResponse(request, plan, stack.id);
  }

  /** One component that fails leaves the others to be created, and itself to the next import. */
  private async create(
    { target }: ImportRequest,
    stack: StackEntity,
    { component, planned }: Step,
    join: (
      c: Array<{ applicationId: string; name: string }>,
    ) => Promise<unknown>,
  ): Promise<void> {
    const { name } = component;
    try {
      await this.access.assertCanCreate(target.user, {
        clusterId: target.clusterId,
        projectId: target.projectId,
      });
      const { applicationId, operationId } = await planned.create!({
        stackId: stack.id,
        componentName: name,
      });
      planned.action = StackImportAction.CREATED;
      planned.operationId = operationId;
      if (!applicationId) return;
      planned.application = await this.apps.findOne({
        where: { id: applicationId },
      });
      await join([{ applicationId, name }]);
    } catch (error) {
      planned.action = StackImportAction.FAILED;
      planned.message = reasonOf(error);
      const left = await planned.leftBehind?.();
      if (!left) return;
      planned.application = left;
      await join([{ applicationId: left.id, name }]).catch(() => undefined);
    }
  }
}
