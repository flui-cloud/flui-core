import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { AppEndpointEntity } from '../../dns/entities/app-endpoint.entity';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { isPlacedIn } from './removal-scope';

const ELSEWHERE =
  'It is recorded as part of this instance but does not run in its space, so Flui left it.';
const SHARED =
  'It is one with something that is not part of this instance, so Flui left it.';

/** Whether what is recorded as an instance's is provably its own, asked before anything of it is touched. */
@Injectable()
export class InstanceOwnership {
  constructor(
    @InjectRepository(AppEndpointEntity)
    private readonly endpoints: Repository<AppEndpointEntity>,
    private readonly lookup: ApplicationsRepository,
  ) {}

  /** By id, those that are not, with the reason in words. */
  async doubts(
    instance: StackInstanceEntity,
    recorded: {
      applications: ApplicationEntity[];
      installs: CatalogInstallEntity[];
    },
  ): Promise<Map<string, string>> {
    const doubts = new Map<string, string>();
    for (const app of recorded.applications) {
      if (!isPlacedIn({ instance }, app)) doubts.set(app.id, ELSEWHERE);
    }
    for (const { applicationId, fqdn } of await this.addressesElsewhere(
      instance,
      recorded.applications,
    )) {
      doubts.set(
        applicationId,
        `Its address ${fqdn} answers for something outside this instance, so Flui left both.`,
      );
    }
    for (const install of recorded.installs) {
      const doubt = await this.doubtAbout(instance, install, doubts);
      if (doubt) doubts.set(install.id, doubt);
    }
    // What an uninstall would take along is as doubtful as the install.
    for (const app of recorded.applications) {
      const installId = installIdOf(app);
      if (!installId || doubts.has(app.id)) continue;
      const known = recorded.installs.some((i) => i.id === installId);
      const doubt = known ? doubts.get(installId) : SHARED;
      if (doubt) doubts.set(app.id, doubt);
    }
    return doubts;
  }

  private async addressesElsewhere(
    { clusterId, namespace }: StackInstanceEntity,
    applications: ApplicationEntity[],
  ): Promise<AppEndpointEntity[]> {
    if (!applications.length) return [];
    const found = await this.endpoints.find({
      where: { applicationId: In(applications.map((app) => app.id)) },
    });
    return found.filter(
      (e) => e.clusterId !== clusterId || e.k8sNamespace !== namespace,
    );
  }

  /** An uninstall takes every application of the install: all of them must be the instance's. */
  private async doubtAbout(
    instance: StackInstanceEntity,
    install: CatalogInstallEntity,
    doubts: ReadonlyMap<string, string>,
  ): Promise<string | null> {
    if (install.clusterId !== instance.clusterId) return ELSEWHERE;
    const parts = [
      ...(await this.lookup.findByIdsLite(install.applicationIds ?? [])),
      ...(await this.lookup.findByCatalogInstall(install.id)),
    ];
    if (!parts.every((app) => isPlacedIn({ instance }, app))) return SHARED;
    const doubtful = parts.find((app) => doubts.has(app.id));
    return doubtful ? doubts.get(doubtful.id)! : null;
  }
}
