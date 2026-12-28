import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  StackManifestComponent,
  StackManifestDependency,
} from '../core/stack-manifest.core';
import { StackImportAction } from '../dto/stack-manifest.dto';
import { SharedDependencyOnCopy, StackEntity } from '../entities/stack.entity';
import { STACK_NAME_TAKEN_CODE, stackConflict } from '../stack-errors';
import { readableCalled, isMember, stacksHolding } from './stack-view.util';
import {
  type ImportPlan,
  type ImportRequest,
  type Step,
  blockTwins,
} from './stack-import-plan';
import { StackCatalogSourceService } from './stack-catalog-source.service';
import { StackMembershipService, inProject } from './stack-membership.service';
import { StackRepositorySourceService } from './stack-repository-source.service';
import { PlannedComponent } from './stack-source';
import { StacksService } from './stacks.service';

type PlannedDependency = ImportPlan['dependencies'][number];

/** What there is already where the file goes. */
interface Present {
  stack: StackEntity | null;
  apps: ApplicationEntity[];
  installs: CatalogInstallEntity[];
  members: ApplicationEntity[];
}

/** What importing a file would do, component by component. Changes nothing. */
@Injectable()
export class StackImportPlannerService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    @InjectRepository(ApplicationServiceEntity)
    private readonly attached: Repository<ApplicationServiceEntity>,
    private readonly access: ApplicationAccessService,
    private readonly stacks: StacksService,
    private readonly membership: StackMembershipService,
    private readonly repositories: StackRepositorySourceService,
    private readonly catalog: StackCatalogSourceService,
  ) {}

  async plan(request: ImportRequest): Promise<ImportPlan> {
    const { manifest, project, target } = request;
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
      steps.push(
        await this.planOne(request, component, {
          stack,
          apps,
          installs,
          members,
        }),
      );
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

  /** A component from the catalog or from a repository, beside what the stack has under its name. */
  private async planOne(
    { target, given }: ImportRequest,
    component: StackManifestComponent,
    { stack, apps, installs, members }: Present,
  ): Promise<Step> {
    const installOf = (app: ApplicationEntity) =>
      installs.find((i) => i.id === app.metadata?.catalogInstallId);
    const install = installs.find((i) => i.componentName === component.name);
    const app =
      members.find(
        (a) => a.componentName === component.name && !installOf(a),
      ) ?? null;
    const values = given.get(component.name) ?? {};
    const another = component.catalog ? app : install;
    let planned: PlannedComponent;
    if (another) {
      planned = {
        source: component.catalog?.slug ?? component.repository!.url,
        action: StackImportAction.BLOCKED,
        message: `The stack already has a component called "${component.name}", and it is another application.`,
      };
    } else if (component.catalog) {
      const own = install && {
        install,
        apps: members.filter((a) => installOf(a)?.id === install.id),
      };
      planned = await this.catalog.plan(target, component, values, own ?? null);
    } else {
      planned = await this.repositories.plan(
        target,
        component,
        values,
        app,
        apps,
      );
    }
    return {
      component,
      planned: await this.withinReach(target.user, planned, stack, apps),
      member: !another && !!(app ?? install),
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

  async serviceApp(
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
      planned.push(
        await this.planDependency(target.user, dependency, {
          hidden: hidden.has(dependency.name),
          picked: chosen.get(dependency.name),
        }),
      );
    }
    return planned;
  }

  private async planDependency(
    user: AuthenticatedUser,
    dependency: StackManifestDependency,
    { hidden, picked }: { hidden: boolean; picked: string | undefined },
  ): Promise<PlannedDependency> {
    const { name, application, address } = dependency;
    const onCopy =
      dependency.onCopy === 'ask'
        ? SharedDependencyOnCopy.ASK
        : SharedDependencyOnCopy.SHARE;
    if (hidden) {
      return {
        dto: {
          name,
          found: false,
          applicationId: null,
          message:
            'The stack already has a shared dependency with this name, and you cannot see what it is. Give the one in the file another name.',
        },
        row: null,
      };
    }
    if (address) {
      return {
        dto: { name, found: true, applicationId: null, message: address },
        row: { name, address, onCopy },
      };
    }
    const missing = (message: string): PlannedDependency => ({
      dto: { name, found: false, applicationId: null, message },
      row: null,
    });
    if (!picked && onCopy === SharedDependencyOnCopy.ASK) {
      return missing(
        `The file asks to choose it each time. It was "${application}": say which application to use.`,
      );
    }
    const found = picked
      ? await this.access.filterReadable(
          user,
          await this.apps.find({
            where: { id: picked, deletedAt: IsNull() },
          }),
        )
      : await readableCalled(this.apps, this.access, user, application!);
    if (found.length === 1) {
      const [{ id, name: called }] = found;
      return {
        dto: { name, found: true, applicationId: id, message: called },
        row: { name, applicationId: id, onCopy },
      };
    }
    if (found.length) {
      return missing(
        `More than one application is called "${application}": say which one to use.`,
      );
    }
    return missing(
      picked
        ? `Application ${picked} not found.`
        : `There is no application called "${application}" here: say which one to use.`,
    );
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
}
