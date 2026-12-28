import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import type { ChosenVersion } from '../core/copy-versions.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../core/stack-snapshot.core';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import { ComponentRepositoryService } from './component-repository.service';
import { StepPlan, portsAskedOf, sharedBy } from './instance-data.core';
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
