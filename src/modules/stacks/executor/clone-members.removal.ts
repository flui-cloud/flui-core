import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationKind } from '../../applications/enums/application-kind.enum';
import { ApplicationDeployService } from '../../applications/services/application-deploy.service';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallerService } from '../../catalog/services/catalog-installer.service';
import { plainly, stoppedHalfway } from '../plain-reason';
import type { CloningStack } from '../repositories/stack-cloning.repository';

export interface CloneMember {
  name: string;
  database: boolean;
  /** Answers with what the cluster said, when its own removal failed. */
  remove: () => Promise<string | null>;
}

/**
 * Takes back what a permanent copy made, through the removals a person asks
 * for. It shares its space with other applications, so only what was recorded
 * as made for it, and is still in its stack, is ever touched.
 */
@Injectable()
export class CloneMembersRemoval {
  private readonly logger = new Logger(CloneMembersRemoval.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    private readonly deploys: ApplicationDeployService,
    private readonly installer: CatalogInstallerService,
  ) {}

  /** One round: what is left after it, and why. Databases go once nothing that writes to them is left. */
  async clear(
    stack: CloningStack,
  ): Promise<{ left: string[]; trouble: string | null }> {
    const members = await this.membersOf(stack);
    const others = members.filter((m) => !m.database);
    const reasons: string[] = [];
    for (const member of others.length ? others : members) {
      const what = `Copy ${stack.id}: "${member.name}" not removed`;
      const reason = await member.remove().then(
        (said) => stoppedHalfway(this.logger, what, said),
        (error) => plainly(this.logger, what, error),
      );
      if (reason) reasons.push(`"${member.name}": ${reason}`);
    }
    return {
      left: (await this.membersOf(stack)).map((m) => m.name),
      trouble: reasons.join(' ') || null,
    };
  }

  private async membersOf({
    id,
    cloning,
  }: CloningStack): Promise<CloneMember[]> {
    const { applicationIds, installIds, requestedBy } = cloning;
    const own = { stackId: id, deletedAt: IsNull() };
    const [apps, installs] = await Promise.all([
      this.applications.find({ where: { ...own, id: In(applicationIds) } }),
      this.installs.find({ where: { ...own, id: In(installIds) } }),
    ]);
    const by = requestedBy ?? undefined;
    const along = { services: installIds };
    return [
      ...installs.map((install) => {
        const parts = apps.filter((app) => installIdOf(app) === install.id);
        return {
          name: install.componentName,
          database: parts.length > 0 && parts.every(isDatabase),
          remove: async () =>
            (await this.installer.uninstall(install.id, by, along)).operation
              ?.errorMessage ?? null,
        };
      }),
      ...apps
        .filter((app) => !installs.some((i) => i.id === installIdOf(app)))
        .map((app) => ({
          name: app.componentName,
          database: isDatabase(app),
          remove: async () =>
            (await this.deploys.deleteApplication(app.id, by, along))
              ?.errorMessage ?? null,
        })),
    ];
  }
}

const isDatabase = ({ kind }: ApplicationEntity): boolean =>
  kind === ApplicationKind.DATABASE;
