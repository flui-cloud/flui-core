import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { withAdvisoryLock } from '../../common/leadership/advisory-lock';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { toComponentName } from '../core/stack-components.core';
import {
  StackManifest,
  StackManifestComponent,
  StackManifestDependency,
  parseStackManifest,
  writeStackManifest,
} from '../core/stack-manifest.core';
import {
  ImportStackDto,
  StackImportAction,
  StackImportComponentDto,
  StackImportDependencyDto,
  StackImportResponseDto,
  StackManifestResponseDto,
} from '../dto/stack-manifest.dto';
import {
  StackComponentResponseDto,
  StackDetailResponseDto,
} from '../dto/stack-response.dto';
import {
  SharedDependencyOnCopy,
  StackEntity,
  StackOrigin,
  StackSharedDependency,
} from '../entities/stack.entity';
import {
  STACK_IMPORT_BLOCKED_CODE,
  STACK_IMPORT_RUNNING_CODE,
  STACK_NAME_TAKEN_CODE,
  cannotExport,
  projectNotFound,
  stackConflict,
} from '../stack-errors';
import { StackCatalogSourceService } from './stack-catalog-source.service';
import {
  StackMembershipService,
  importLock,
  inProject,
} from './stack-membership.service';
import { StackRepositorySourceService } from './stack-repository-source.service';
import {
  DescribedComponent,
  ImportTarget,
  PlannedComponent,
  reasonOf,
} from './stack-source';
import { isMember, stacksHolding } from './stack-view.util';
import { StacksService } from './stacks.service';

interface Step {
  component: StackManifestComponent;
  planned: PlannedComponent;
  /** Already in the stack under this name. */
  member: boolean;
}

interface ImportPlan {
  stack: StackEntity | null;
  /** What the caller may change of a stack that was there. */
  allowed?: ReadonlySet<string>;
  steps: Step[];
  dependencies: Array<{
    dto: StackImportDependencyDto;
    row: StackSharedDependency | null;
  }>;
  notes: string[];
}

interface ImportRequest {
  manifest: StackManifest;
  target: ImportTarget;
  project: ProjectEntity;
  given: Map<string, Record<string, string>>;
  chosen: Map<string, string>;
}

const ROOM_NOT_SUMMED =
  'Room on the cluster is checked for each application on its own, not for all of them together.';

/** A stack as a file, and a file as a stack. */
@Injectable()
export class StackManifestService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    @InjectRepository(ApplicationServiceEntity)
    private readonly attached: Repository<ApplicationServiceEntity>,
    @InjectRepository(ProjectEntity)
    private readonly projects: Repository<ProjectEntity>,
    private readonly access: ApplicationAccessService,
    private readonly stacks: StacksService,
    private readonly membership: StackMembershipService,
    private readonly repositories: StackRepositorySourceService,
    private readonly catalog: StackCatalogSourceService,
  ) {}

  async export(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
  ): Promise<StackManifestResponseDto> {
    const stack = await this.stacks.get(user, projectId, stackId);
    if (stack.partial) {
      throw new ForbiddenException(
        'You cannot read every application of this stack, so its file would be missing some.',
      );
    }
    if (stack.saved) await this.assertNoneArriving(stack);
    const ids = stack.components.flatMap((c) =>
      c.applications.map((a) => a.id),
    );
    const apps = new Map(
      (await this.apps.find({ where: { id: In(ids) } })).map((a) => [a.id, a]),
    );
    const owned = await this.attached.find({
      where: { bbApplicationId: In(ids), deletedAt: IsNull() },
    });
    const components: StackManifestComponent[] = [];
    const notes: string[] = [];
    for (const component of stack.components) {
      const own = component.applications.map((a) => apps.get(a.id)!);
      const service = owned.find((s) =>
        own.some((a) => a.id === s.bbApplicationId),
      );
      const owner =
        service &&
        stack.components.find((c) =>
          c.applications.some((a) => a.id === service.applicationId),
        );
      if (owner) {
        components.push({
          name: component.name,
          partOf: { component: owner.name, service: service.name },
        });
        continue;
      }
      const described = await this.describe(component, own);
      components.push({ name: component.name, ...described.component });
      notes.push(...described.notes);
    }
    const shared = await this.sharedOf(user, stack);
    const text = writeStackManifest({
      kind: 'Stack',
      apiVersion: 'flui.cloud/v1beta1',
      metadata: { name: stack.name },
      components,
      ...(shared.length ? { sharedDependencies: shared } : {}),
    });
    try {
      parseStackManifest(text);
    } catch (error) {
      throw cannotExport(
        `This stack does not fit in a file. ${reasonOf(error)}`,
      );
    }
    return {
      fileName: `${toComponentName(stack.name)}.stack.yaml`,
      manifest: text,
      notes,
    };
  }

  private async describe(
    component: StackComponentResponseDto,
    apps: ApplicationEntity[],
  ): Promise<DescribedComponent> {
    if (component.catalogInstallId) {
      const install = await this.installs.findOne({
        where: { id: component.catalogInstallId },
      });
      return this.catalog.describe(install!, apps);
    }
    const [app] = apps;
    if (app.sourceType !== ApplicationSourceType.GIT_BUILD) {
      throw cannotExport(
        `"${app.name}" comes neither from a repository nor from the catalog, so a stack file has nothing to point at. Take it out of the stack to export the rest.`,
      );
    }
    return this.repositories.describe(app);
  }

  /** An install with no application yet is in no list of components. */
  private async assertNoneArriving(
    stack: StackDetailResponseDto,
  ): Promise<void> {
    const listed = new Set(stack.components.map((c) => c.catalogInstallId));
    const installs = await this.installs.find({
      where: {
        stackId: stack.id,
        status: Not(CatalogInstallStatus.UNINSTALLED),
        deletedAt: IsNull(),
      },
    });
    const missing = installs.find((i) => !listed.has(i.id));
    if (missing) {
      throw cannotExport(
        `"${missing.displayName}" is not installed yet. Export the stack when it is, or remove it.`,
      );
    }
  }

  private async sharedOf(
    user: AuthenticatedUser,
    stack: StackDetailResponseDto,
  ): Promise<StackManifestDependency[]> {
    const lost = stack.sharedDependencies.find((d) => d.unavailable);
    if (lost) {
      throw cannotExport(
        `The shared dependency "${lost.name}" was deleted, or you cannot read it. Remove it from the stack or point it at another application.`,
      );
    }
    const shared: StackManifestDependency[] = [];
    for (const { name, address, applicationId, onCopy } of [
      ...stack.sharedDependencies,
    ].sort((a, b) => a.name.localeCompare(b.name))) {
      shared.push({
        name,
        ...(applicationId
          ? { application: await this.nameOf(user, applicationId) }
          : { address: address! }),
        ...(onCopy === SharedDependencyOnCopy.ASK ? { onCopy: 'ask' } : {}),
      });
    }
    return shared;
  }

  /** Its name, or its short name when others the caller sees are called the same. */
  private async nameOf(user: AuthenticatedUser, id: string): Promise<string> {
    const app = await this.apps.findOne({ where: { id } });
    const alike = await this.readableCalled(user, app!.name);
    return alike.length > 1 ? app!.slug : app!.name;
  }

  private async readableCalled(
    user: AuthenticatedUser,
    ref: string,
  ): Promise<ApplicationEntity[]> {
    const found = await this.apps.find({
      where: [
        { name: ref, stackInstanceId: IsNull(), deletedAt: IsNull() },
        { slug: ref, stackInstanceId: IsNull(), deletedAt: IsNull() },
      ],
    });
    return this.access.filterReadable(user, found);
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
      const plan = await this.plan(request);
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

  private async plan(request: ImportRequest): Promise<ImportPlan> {
    const { manifest, project, target, given } = request;
    const { name } = manifest.metadata;
    const stack = await this.membership.findByName(project.id, name);
    if (stack && stack.clusterId !== target.clusterId) {
      throw stackConflict(
        STACK_NAME_TAKEN_CODE,
        `This project already has a stack called "${name}", on another cluster. Give the one in the file another name.`,
      );
    }
    const allowed =
      stack &&
      (await this.stacks.changeable(target.user, project.id, stack.id));
    if (stack && !allowed) {
      throw new ForbiddenException(
        `This project already has a stack called "${name}", and you are not allowed to change all of it. Give the one in the file another name.`,
      );
    }
    const apps = await this.apps.find({ where: inProject(project) });
    const installs = stack
      ? await this.installs.find({
          where: {
            stackId: stack.id,
            status: Not(CatalogInstallStatus.UNINSTALLED),
            deletedAt: IsNull(),
          },
        })
      : [];
    const members = stack ? apps.filter((a) => isMember(stack, a)) : [];
    const installOf = (app: ApplicationEntity) =>
      installs.find((i) => i.id === app.metadata?.catalogInstallId);

    const steps: Step[] = [];
    for (const component of manifest.components) {
      if (component.partOf) continue;
      const install = installs.find((i) => i.componentName === component.name);
      const app =
        members.find(
          (a) => a.componentName === component.name && !installOf(a),
        ) ?? null;
      const values = given.get(component.name) ?? {};
      const another = component.catalog ? app : install;
      const planned = another
        ? {
            source: component.catalog?.slug ?? component.repository!.url,
            action: StackImportAction.BLOCKED,
            message: `The stack already has a component called "${component.name}", and it is another application.`,
          }
        : component.catalog
          ? await this.catalog.plan(
              target,
              component,
              values,
              install
                ? {
                    install,
                    apps: members.filter(
                      (a) => installOf(a)?.id === install.id,
                    ),
                  }
                : null,
            )
          : await this.repositories.plan(target, component, values, app, apps);
      steps.push({
        component,
        planned: await this.withinReach(target.user, planned, stack, apps),
        member: !another && !!(app ?? install),
      });
    }
    for (const component of manifest.components) {
      if (!component.partOf) continue;
      steps.push({
        component,
        planned: await this.withinReach(
          target.user,
          await this.planService(component.partOf, steps),
          stack,
          apps,
        ),
        member: false,
      });
    }

    blockTwins(steps);

    const named = new Set(manifest.components.map((c) => c.name));
    const extra = [
      ...installs
        .filter(
          (i) =>
            members.some((a) => installOf(a) === i) ||
            i.userId === target.user.userId ||
            target.user.isAdmin,
        )
        .map((i) => i.componentName),
      ...members.filter((a) => !installOf(a)).map((a) => a.componentName),
    ].filter((n) => n && !named.has(n));
    return {
      stack,
      allowed: allowed ?? undefined,
      steps: manifest.components.map(
        (c) => steps.find((s) => s.component === c)!,
      ),
      dependencies: await this.planDependencies(request, stack),
      notes: extra.length
        ? [
            `Already in the stack and not in the file, left as they are: ${extra.join(', ')}.`,
          ]
        : [],
    };
  }

  /** What is there already is taken in or finished only by who may change it. */
  private async withinReach(
    user: AuthenticatedUser,
    planned: PlannedComponent,
    stack: StackEntity | null,
    inThis: ApplicationEntity[],
  ): Promise<PlannedComponent> {
    const { application, source } = planned;
    if (!application) return planned;
    const refuse = (message: string): PlannedComponent => ({
      source,
      action: StackImportAction.BLOCKED,
      message,
    });
    const installId = installIdOf(application);
    const whole = installId
      ? inThis.filter((a) => installIdOf(a) === installId)
      : [application];
    const readable = await this.access.filterReadable(user, whole);
    let reachable = readable.length === whole.length;
    for (const app of whole) {
      reachable &&= await this.access.can(user, IAM_PERMISSION.APP_WRITE, app);
    }
    if (!reachable) {
      return refuse(
        'It is already in this project, and you are not allowed to change it.',
      );
    }
    const holding = (await stacksHolding(this.db.manager, [application])).get(
      application.id,
    );
    if (holding && holding.id !== stack?.id) {
      return refuse(`It is already in the stack "${holding.name}".`);
    }
    return planned;
  }

  private async planService(
    { component, service }: { component: string; service: string },
    steps: Step[],
  ): Promise<PlannedComponent> {
    const source = `the service ${service} of ${component}`;
    const owner = steps.find((s) => s.component.name === component)!.planned;
    if (owner.action === StackImportAction.EXISTS) {
      const app = await this.serviceApp(owner.application!.id, service);
      return app
        ? { source, action: StackImportAction.INCLUDED, application: app }
        : {
            source,
            action: StackImportAction.BLOCKED,
            message: `"${component}" is there without it. Deploy "${component}" again first.`,
          };
    }
    if (owner.services && !owner.services.includes(service)) {
      return {
        source,
        action: StackImportAction.BLOCKED,
        message: `The flui.yaml of "${component}" has no service called "${service}".`,
      };
    }
    return { source, action: StackImportAction.INCLUDED };
  }

  private async serviceApp(
    applicationId: string,
    name: string,
  ): Promise<ApplicationEntity | null> {
    const row = await this.attached.findOne({
      where: { applicationId, name, deletedAt: IsNull() },
    });
    if (!row?.bbApplicationId) return null;
    return this.apps.findOne({
      where: { id: row.bbApplicationId, deletedAt: IsNull() },
    });
  }

  private async planDependencies(
    { manifest, target, chosen }: ImportRequest,
    stack: StackEntity | null,
  ): Promise<ImportPlan['dependencies']> {
    const planned: ImportPlan['dependencies'] = [];
    const hidden = await this.hiddenIn(target.user, stack);
    for (const dependency of manifest.sharedDependencies ?? []) {
      const { name, application, address } = dependency;
      const onCopy =
        dependency.onCopy === 'ask'
          ? SharedDependencyOnCopy.ASK
          : SharedDependencyOnCopy.SHARE;
      if (hidden.has(name)) {
        planned.push({
          dto: {
            name,
            found: false,
            applicationId: null,
            message:
              'The stack already has a shared dependency with this name, and you cannot see what it is. Give the one in the file another name.',
          },
          row: null,
        });
        continue;
      }
      if (address) {
        planned.push({
          dto: { name, found: true, applicationId: null, message: address },
          row: { name, address, onCopy },
        });
        continue;
      }
      const missing = (message: string) =>
        planned.push({
          dto: { name, found: false, applicationId: null, message },
          row: null,
        });
      const picked = chosen.get(name);
      if (!picked && onCopy === SharedDependencyOnCopy.ASK) {
        missing(
          `The file asks to choose it each time. It was "${application}": say which application to use.`,
        );
        continue;
      }
      const found = picked
        ? await this.access.filterReadable(
            target.user,
            await this.apps.find({
              where: { id: picked, deletedAt: IsNull() },
            }),
          )
        : await this.readableCalled(target.user, application!);
      if (found.length === 1) {
        const [{ id, name: called }] = found;
        planned.push({
          dto: { name, found: true, applicationId: id, message: called },
          row: { name, applicationId: id, onCopy },
        });
      } else if (found.length) {
        missing(
          `More than one application is called "${application}": say which one to use.`,
        );
      } else {
        missing(
          picked
            ? `Application ${picked} not found.`
            : `There is no application called "${application}" here: say which one to use.`,
        );
      }
    }
    return planned;
  }

  /** The shared dependencies of a stack that are applications the caller may not read. */
  private async hiddenIn(
    user: AuthenticatedUser,
    stack: StackEntity | null,
  ): Promise<ReadonlySet<string>> {
    const { sharedDependencies } = stack
      ? await this.stacks.get(user, stack.projectId, stack.id)
      : { sharedDependencies: [] };
    return new Set(
      sharedDependencies
        .filter((d) => d.unavailable && !d.deleted)
        .map((d) => d.name),
    );
  }

  private async run(request: ImportRequest): Promise<StackImportResponseDto> {
    const { manifest, project, target } = request;
    const plan = await this.plan(request);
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
      const app = owner && (await this.serviceApp(owner.id, partOf.service));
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

/** Two files of one repository with one name would be deployed over each other. */
function blockTwins(steps: Step[]): void {
  const first = new Map<string, string>();
  for (const step of steps) {
    const { identity, source } = step.planned;
    if (!identity) continue;
    const twin = first.get(identity);
    if (!twin) {
      first.set(identity, step.component.name);
      continue;
    }
    step.planned = {
      source,
      action: StackImportAction.BLOCKED,
      message: `It would be the same application as "${twin}": same repository, branch and name. Give it another name with repository.name.`,
    };
  }
}

function givenValues(
  manifest: StackManifest,
  values: ImportStackDto['values'],
): ImportRequest['given'] {
  const given: ImportRequest['given'] = new Map();
  for (const [name, own] of Object.entries(values ?? {})) {
    const component = manifest.components.find((c) => c.name === name);
    if (!component) {
      throw new BadRequestException(
        `Values were given for "${name}", which is not a component of this file.`,
      );
    }
    if (!own || typeof own !== 'object' || Array.isArray(own)) {
      throw new BadRequestException(
        `The values of "${name}" must be given by variable name.`,
      );
    }
    for (const [variable, value] of Object.entries(own)) {
      if (!component.variables?.includes(variable)) {
        throw new BadRequestException(
          `The file does not list ${variable} among the variables of "${name}".`,
        );
      }
      if (typeof value !== 'string') {
        throw new BadRequestException(
          `The value of ${variable} of "${name}" must be text.`,
        );
      }
    }
    given.set(name, { ...own });
  }
  return given;
}

function chosenDependencies(
  manifest: StackManifest,
  chosen: ImportStackDto['sharedDependencies'],
): ImportRequest['chosen'] {
  const picked = new Map<string, string>();
  for (const [name, id] of Object.entries(chosen ?? {})) {
    if (
      !manifest.sharedDependencies?.some(
        (d) => d.name === name && d.application,
      )
    ) {
      throw new BadRequestException(
        `The file has no shared dependency called "${name}" that is an application.`,
      );
    }
    if (typeof id !== 'string' || !UUID.test(id)) {
      throw new BadRequestException(
        `Give the shared dependency "${name}" as the id of an application.`,
      );
    }
    picked.set(name, id);
  }
  return picked;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** All or nothing before the first creation: what is known to fail stops the import whole. */
function assertNothingBlocks(plan: ImportPlan): void {
  const against = [
    ...plan.steps
      .filter((s) => s.planned.action === StackImportAction.BLOCKED)
      .map((s) => `${s.component.name}: ${s.planned.message}`),
    ...plan.dependencies
      .filter((d) => !d.dto.found)
      .map((d) => `${d.dto.name}: ${d.dto.message}`),
  ];
  if (against.length === 0) return;
  throw new HttpException(
    {
      statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
      code: STACK_IMPORT_BLOCKED_CODE,
      message: `Nothing was created. ${against.join(' ')}`,
    },
    HttpStatus.UNPROCESSABLE_ENTITY,
  );
}

function toResponse(
  { manifest }: ImportRequest,
  plan: ImportPlan,
  stackId?: string,
): StackImportResponseDto {
  const wrong = [StackImportAction.BLOCKED, StackImportAction.FAILED];
  return {
    name: manifest.metadata.name,
    stackId: stackId ?? plan.stack?.id ?? null,
    planOnly: !stackId,
    ok:
      plan.steps.every((s) => !wrong.includes(s.planned.action)) &&
      plan.dependencies.every((d) => d.dto.found),
    components: plan.steps.map(
      ({ component, planned }): StackImportComponentDto => ({
        name: component.name,
        source: planned.source,
        action: planned.action,
        message: planned.message ?? null,
        missingVariables: planned.missing ?? [],
        applicationId: planned.application?.id ?? null,
        operationId: planned.operationId ?? null,
      }),
    ),
    sharedDependencies: plan.dependencies.map((d) => d.dto),
    notes: plan.notes,
  };
}
