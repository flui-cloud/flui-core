import { Injectable, NotFoundException } from '@nestjs/common';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationsRepository } from '../applications/repositories/applications.repository';
import {
  ComponentDataCapabilities,
  DataCapabilitiesOfSet,
  describeApp,
  describeSet,
} from './data-capabilities.core';

/** What can be done with the data of an application, read from its record alone. */
@Injectable()
export class DataCapabilitiesService {
  constructor(private readonly applications: ApplicationsRepository) {}

  async forApplication(id: string): Promise<ComponentDataCapabilities> {
    const app = await this.applications.findByIdLite(id);
    if (!app) throw new NotFoundException(`Application ${id} not found`);
    return describeApp(app);
  }

  /** For components the caller has already checked it may read. */
  forComponents(apps: ApplicationEntity[]): DataCapabilitiesOfSet {
    return describeSet(apps);
  }
}
