import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Not, IsNull, Raw, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../entities/sandbox-tenant.entity';
import {
  SandboxScope,
  SandboxScopeField,
} from '../constants/sandbox-projection';
import { SANDBOX_CONFIG, SandboxConfig } from '../sandbox.config';
import { SHOWCASE_TAG } from '../../iam/constants/iam-showcase';
import { SANDBOX_SPACE, SandboxSpaceReader } from './sandbox-space.reader';

/**
 * Where a projection's idea of "yours" comes from.
 *
 * Both answers are derived from the guest's own rows — the tenancy for the
 * cluster, the guest's applications for the projects — never from
 * `SANDBOX_CLUSTER_ID`. A tenancy claimed before the setting changed would
 * otherwise be shown a cluster it is not on.
 */
@Injectable()
export class SandboxScopeService {
  constructor(
    @InjectRepository(SandboxTenantEntity)
    private readonly tenants: Repository<SandboxTenantEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @Inject(SANDBOX_CONFIG) private readonly config: SandboxConfig,
    @Optional()
    @Inject(SANDBOX_SPACE)
    private readonly spaces?: SandboxSpaceReader,
  ) {}

  async resolve(
    userId: string,
    needs: readonly SandboxScopeField[],
    visitor = true,
  ): Promise<SandboxScope> {
    const [
      clusterId,
      projectIds,
      applicationIds,
      showcaseApplicationIds,
      space,
    ] = await Promise.all([
      needs.includes('clusterId') ? this.clusterIdFor(userId) : null,
      needs.includes('projectIds')
        ? this.projectIdsFor(userId, visitor)
        : new Set<string>(),
      needs.includes('applicationIds')
        ? this.applicationIdsFor(userId)
        : new Set<string>(),
      needs.includes('showcaseApplicationIds')
        ? this.showcaseApplicationIds()
        : new Set<string>(),
      needs.includes('space') && this.spaces
        ? this.spaces.quotaFor(userId)
        : null,
    ]);
    return {
      userId,
      visitor,
      clusterId,
      projectIds,
      applicationIds,
      showcaseApplicationIds,
      space,
    };
  }

  private async clusterIdFor(userId: string): Promise<string | null> {
    const tenant = await this.tenants.findOne({
      where: { userId, state: SandboxTenantState.CLAIMED },
      select: { id: true, clusterId: true },
    });
    // A guest who has not deployed yet holds no area, and still needs to see
    // the one cluster their first deploy is allowed on.
    return tenant?.clusterId ?? this.config.clusterId ?? null;
  }

  private async applicationIdsFor(userId: string): Promise<Set<string>> {
    const rows = await this.applications.find({
      where: { userId },
      select: { id: true },
    });
    return new Set(rows.map((row) => row.id));
  }

  private async showcaseApplicationIds(): Promise<Set<string>> {
    const rows = await this.applications.find({
      where: {
        deletedAt: IsNull(),
        tags: Raw((tags) => `${tags} @> :showcase::jsonb`, {
          showcase: JSON.stringify([SHOWCASE_TAG]),
        }),
      },
      select: { id: true },
    });
    return new Set(rows.map((row) => row.id));
  }

  /**
   * A visitor sees the projects the showcase lives in: they already see those
   * applications, and a list that hides where they are reads as "no projects"
   * next to them. A signed-in guest sees their own: the ones holding their
   * applications, and their space's project before their first deploy lands.
   */
  private async projectIdsFor(
    userId: string,
    visitor: boolean,
  ): Promise<Set<string>> {
    const own = { userId, projectId: Not(IsNull()), deletedAt: IsNull() };
    const showcase = {
      projectId: Not(IsNull()),
      deletedAt: IsNull(),
      tags: Raw((tags) => `${tags} @> :showcase::jsonb`, {
        showcase: JSON.stringify([SHOWCASE_TAG]),
      }),
    };
    const [rows, area] = await Promise.all([
      this.applications.find({
        where: visitor ? [own, showcase] : [own],
        select: { id: true, projectId: true },
      }),
      visitor
        ? null
        : this.tenants.findOne({
            where: { userId, state: SandboxTenantState.CLAIMED },
            select: { id: true, projectId: true },
          }),
    ]);
    return new Set(
      [...rows.map((row) => row.projectId), area?.projectId].filter(
        (id): id is string => typeof id === 'string',
      ),
    );
  }
}
