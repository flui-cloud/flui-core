import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationKind } from '../../applications/enums/application-kind.enum';
import { ApplicationDeployService } from '../../applications/services/application-deploy.service';
import { installIdOf } from '../../applications/services/application-grouping.core';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { CatalogInstallerService } from '../../catalog/services/catalog-installer.service';
import { plainly, stoppedHalfway } from '../plain-reason';
import { InstanceOwnership } from './instance-ownership';
import { Remain, RemovalScope, nameOf } from './removal-scope';

interface Member {
  id: string;
  kind: string;
  name: string;
  database: boolean;
  doubt: string | null;
  /** Answers with what the cluster said, when its own removal failed. */
  remove: () => Promise<string | null>;
}

/**
 * The applications and installs of an instance, through the same removals a
 * person asks for. Those are repeatable, and never told of a service outside
 * the instance: only its own installs may go along.
 */
@Injectable()
export class InstanceMembersRemoval {
  private readonly logger = new Logger(InstanceMembersRemoval.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(CatalogInstallEntity)
    private readonly installs: Repository<CatalogInstallEntity>,
    private readonly ownership: InstanceOwnership,
    private readonly deploys: ApplicationDeployService,
    private readonly installer: CatalogInstallerService,
  ) {}

  /** Databases are asked last, once nothing that writes to them is left. */
  async clear(scope: RemovalScope): Promise<Remain[]> {
    const { cluster } = scope;
    const members = await this.membersOf(scope);
    const sure = members.filter((m) => !m.doubt);
    const others = sure.filter((m) => !m.database);
    const reasons = new Map<string, string | null>();
    for (const member of others.length ? others : sure) {
      const what = `Removal of ${scope.instance.id}: "${member.name}" is still there`;
      reasons.set(
        member.id,
        await member.remove().then(
          (said) => stoppedHalfway(this.logger, what, said),
          (error) => plainly(this.logger, what, error),
        ),
      );
    }
    return (await this.membersOf(scope)).map((m) => ({
      kind: m.kind,
      name: m.name,
      where: cluster.name,
      ...(m.doubt
        ? { notOurs: true as const, reason: m.doubt }
        : { reason: reasons.get(m.id) ?? 'It is being removed.' }),
    }));
  }

  private async membersOf(scope: RemovalScope): Promise<Member[]> {
    const { instance } = scope;
    const where = { stackInstanceId: instance.id, deletedAt: IsNull() };
    const apps = await this.applications.find({ where });
    const installs = await this.installs.find({ where });
    const doubts = await this.ownership.doubts(instance, {
      applications: apps,
      installs: scope.recorded.installs,
    });
    const own = { services: scope.installs.map((i) => i.id) };
    const by = instance.requestedBy ?? undefined;
    const members: Member[] = [];
    for (const install of installs) {
      const parts = apps.filter((app) => installIdOf(app) === install.id);
      members.push({
        id: install.id,
        kind: 'install',
        name: install.componentName ?? install.displayName,
        database:
          parts.length > 0 &&
          parts.every((app) => app.kind === ApplicationKind.DATABASE),
        doubt: doubts.get(install.id) ?? null,
        remove: async () =>
          (await this.installer.uninstall(install.id, by, own)).operation
            ?.errorMessage ?? null,
      });
    }
    for (const app of apps) {
      const installId = installIdOf(app);
      if (installId && installs.some((i) => i.id === installId)) continue;
      members.push({
        id: app.id,
        kind: 'application',
        name: nameOf(app),
        database: app.kind === ApplicationKind.DATABASE,
        doubt: doubts.get(app.id) ?? null,
        remove: async () =>
          (await this.deploys.deleteApplication(app.id, by, own))
            ?.errorMessage ?? null,
      });
    }
    return members;
  }
}
