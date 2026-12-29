import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import type { ChosenVersion } from '../core/copy-versions.core';
import type {
  CopyRefusal,
  SnapshotComponent,
  StackSnapshot,
} from '../core/stack-snapshot.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { ComponentRepositoryService } from './component-repository.service';
import {
  type InstanceData,
  StepPlan,
  portsAskedOf,
  sharedBy,
  whyNoCommand,
} from './instance-data.core';
import {
  engineOf,
  isDatabaseAddress,
  onDatabasePort,
} from './step-scripts.core';

type Choices = StackInstanceEntity['dependencyChoices'];

/** The steps of one version that Flui is ready to run on the data of an instance. */
@Injectable()
export class StepPlansService {
  constructor(
    private readonly repository: ComponentRepositoryService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
  ) {}

  async planOf(
    app: ApplicationEntity,
    component: SnapshotComponent,
    version: ChosenVersion,
    snapshot: StackSnapshot,
    choices: Choices,
  ): Promise<StepPlan> {
    return this.awayFromReal(
      await this.repository.planOf(app, component, version, snapshot),
      component,
      snapshot,
      choices,
    );
  }

  /**
   * What is known of an update before it begins: the commands the new versions
   * of an instance cannot run. A repository that does not answer is asked again
   * once it is at work. `applied` are those that ran their steps already.
   */
  async whyNotUpdated(
    members: ApplicationEntity[],
    versions: ChosenVersion[],
    snapshot: StackSnapshot,
    choices: Choices,
    applied: InstanceData['applied'] = {},
  ): Promise<CopyRefusal[]> {
    const refused: CopyRefusal[] = [];
    for (const version of versions) {
      const component = snapshot.components.find(
        (c) => c.applicationId === version.applicationId,
      );
      const app = members.find((a) => a.componentName === component?.name);
      if (!app || !version.image) continue;
      if (applied[app.id] === version.image.digest) continue;
      const plan = await this.planOf(
        app,
        component,
        version,
        snapshot,
        choices,
      ).catch(() => null);
      const steps = plan?.steps.filter((s) => s.on.includes('update'));
      const reason = steps && whyNoCommand(app, steps);
      if (reason) {
        refused.push({ component: component.label, field: null, reason });
      }
    }
    return refused;
  }

  /** A command goes wherever the variables of its application lead, and a shared database is the real one. */
  private async awayFromReal(
    plan: StepPlan,
    component: SnapshotComponent,
    { shared }: StackSnapshot,
    choices: Choices,
  ): Promise<StepPlan> {
    const names = plan.steps.some((s) => s.run) ? sharedBy(component) : [];
    if (!names.length) return plan;
    const used = names.map((name) => {
      const chosen = choices?.find((c) => c.name === name);
      const declared = shared.find((s) => s.name === name);
      const at =
        chosen?.applicationId || chosen?.address
          ? chosen
          : {
              applicationId: declared?.application?.id,
              address: declared?.address,
            };
      return { name, ...at };
    });
    const apps = await this.applications.find({
      where: { id: In(used.flatMap((u) => u.applicationId ?? [])) },
    });
    const real = used
      .map(({ name, applicationId, address }) => {
        const app = apps.find((a) => a.id === applicationId);
        const asked = portsAskedOf(name, component).some(onDatabasePort);
        return app
          ? { name: app.name, is: asked || !!engineOf(app) }
          : { name, is: asked || (!!address && isDatabaseAddress(address)) };
      })
      .find((d) => d.is);
    if (!real) return plan;
    return {
      ...plan,
      steps: plan.steps.filter((s) => !s.run),
      note: `"${component.label}": it reads "${real.name}", a database the stack shares and that is real, so none of its commands was run.`,
    };
  }
}
