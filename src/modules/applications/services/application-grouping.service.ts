import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, IsNull } from 'typeorm';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { canResume } from '../../catalog/utils/can-resume';
import { StackEntity } from '../../stacks/entities/stack.entity';
import { ApplicationEntity } from '../entities/application.entity';
import { installIdOf, pickPrimaryComponent } from './application-grouping.core';
import { ApplicationStatus } from '../enums/application-status.enum';
import {
  ApplicationGroupDto,
  ApplicationGroupType,
} from '../dto/application-group.dto';
import { ApplicationService } from './application.service';
import {
  ApplicationAccessService,
  withholdDataFrom,
} from './application-access.service';
import { ApplicationResponseDto } from '../dto/application-response.dto';
import { ReconciliationStatus } from '../../infrastructure/shared/enums/reconciliation-status.enum';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';

const STATUS_SEVERITY: ApplicationStatus[] = [
  ApplicationStatus.FAILED,
  ApplicationStatus.DEGRADED,
  ApplicationStatus.DELETING,
  ApplicationStatus.ROLLING_BACK,
  ApplicationStatus.UPDATING,
  ApplicationStatus.WAITING_FOR_ROOM,
  ApplicationStatus.PROVISIONING,
  ApplicationStatus.AWAITING_BUILD,
  ApplicationStatus.PENDING,
  ApplicationStatus.STOPPED,
  ApplicationStatus.RUNNING,
  ApplicationStatus.DELETED,
];

@Injectable()
export class ApplicationGroupingService {
  constructor(
    private readonly applicationService: ApplicationService,
    @InjectRepository(CatalogInstallEntity)
    private readonly installRepo: Repository<CatalogInstallEntity>,
    private readonly access: ApplicationAccessService,
    @InjectRepository(StackEntity)
    private readonly stackRepo?: Repository<StackEntity>,
  ) {}

  async listGroupedByCluster(
    clusterId: string,
    user?: AuthenticatedUser,
    show: { stacks?: boolean } = {},
  ): Promise<ApplicationGroupDto[]> {
    const all = await this.applicationService.findByClusterId(clusterId, {
      permanent: true,
    });
    // Resource-aware: a non-admin only sees groups whose components they may read.
    // Composed installs whose components are all filtered out simply don't appear.
    const apps = user ? await this.access.filterReadable(user, all) : all;
    const installs = await this.installRepo.find({
      where: { clusterId, deletedAt: IsNull() },
      relations: ['definition'],
    });
    const installById = new Map(installs.map((i) => [i.id, i]));

    const stackById = show.stacks
      ? await this.stacksOf(clusterId, apps, user)
      : new Map<string, StackEntity>();

    const byStack = new Map<string, ApplicationEntity[]>();
    const byInstall = new Map<string, ApplicationEntity[]>();
    const standalone: ApplicationEntity[] = [];
    for (const app of apps) {
      if (app.stackId && stackById.has(app.stackId)) {
        byStack.set(app.stackId, [...(byStack.get(app.stackId) ?? []), app]);
        continue;
      }
      const installId = installIdOf(app);
      if (installId && installById.has(installId)) {
        const bucket = byInstall.get(installId) ?? [];
        bucket.push(app);
        byInstall.set(installId, bucket);
      } else {
        standalone.push(app);
      }
    }

    // Enriched exactly like the flat listing: `url` for what is
    // publicly served, `internalUrl` for what is not, `endpointStatus` for what
    // is still being provisioned. This is the shape the dashboard and the CLI
    // draw from, so a standalone application used to appear here with no
    // address at all — decision 43. Two queries for the whole page, not one per
    // application, and the endpoint state the composed group needs comes back
    // on the component DTOs instead of a second batched read.
    const dtos = await this.applicationService.toResponseDtosWithUrls(apps);

    // What the caller may do with each component, exactly as the flat listing
    // attaches it. Left off here, the page that draws from this shape could not
    // tell an application in the showcase from one of its own — the fact lives
    // on `access`, and a list that omits it forces the interface to guess.
    if (user) {
      const access = await this.access.summarise(user, apps);
      for (const [i, dto] of dtos.entries()) {
        dto.access = access.get(dto.id);
        dtos[i] = withholdDataFrom(dto, dto.access);
      }
    }

    const dtoById = new Map(dtos.map((d) => [d.id, d]));

    const groups: ApplicationGroupDto[] = [];
    for (const [stackId, components] of byStack) {
      groups.push(
        this.toStackGroup(
          stackById.get(stackId)!,
          components,
          dtoById,
          installById,
        ),
      );
    }
    for (const [installId, components] of byInstall) {
      groups.push(
        this.toComposedGroup(installById.get(installId)!, components, dtoById),
      );
    }
    for (const app of standalone) {
      groups.push(this.toStandaloneGroup(app, dtoById.get(app.id)));
    }

    return groups.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  /** A sandbox guest cannot reach stacks, so their list stays by install. */
  private async stacksOf(
    clusterId: string,
    apps: ApplicationEntity[],
    user?: AuthenticatedUser,
  ): Promise<Map<string, StackEntity>> {
    const ids = [
      ...new Set(apps.map((a) => a.stackId).filter((id): id is string => !!id)),
    ];
    if (!this.stackRepo || ids.length === 0) return new Map();
    if (user && (await this.access.isSandboxGuest(user))) return new Map();
    const stacks = await this.stackRepo.find({
      where: { id: In(ids), clusterId, deletedAt: IsNull() },
    });
    return new Map(stacks.map((s) => [s.id, s]));
  }

  private toStackGroup(
    stack: StackEntity,
    components: ApplicationEntity[],
    dtoById: Map<string, ApplicationResponseDto>,
    installById: Map<string, CatalogInstallEntity>,
  ): ApplicationGroupDto {
    const primary = pickPrimaryComponent(undefined, components);
    const dtos = components.map((c) => {
      const dto = dtoById.get(c.id) ?? this.applicationService.toResponseDto(c);
      dto.composedAppName = stack.name;
      dto.componentName = c.componentName ?? undefined;
      dto.isPrimary = c.id === primary?.id;
      return dto;
    });
    const primaryDto = dtos.find((d) => d.isPrimary);
    return {
      id: stack.id,
      type: ApplicationGroupType.COMPOSED,
      name: stack.name,
      slug: stack.slug,
      status: this.aggregateStatus(components.map((c) => c.status)),
      category: (primary ?? components[0]).category,
      clusterId: stack.clusterId,
      url: primaryDto?.url,
      internalUrl: primaryDto?.internalUrl,
      stackId: stack.id,
      installs: [...new Set(components.map(installIdOf))].flatMap((id) => {
        const install = installById.get(id ?? '');
        if (!install) return [];
        const own = components.filter((c) => installIdOf(c) === id);
        const url = this.urlOf(install, own, dtoById);
        return [{ id: install.id, name: install.displayName, url }];
      }),
      primaryComponentId: primary?.id,
      componentCount: components.length,
      replicas: totalReplicas(dtos),
      components: dtos,
      createdAt: stack.createdAt,
      updatedAt: components.reduce(
        (max, c) => (c.updatedAt > max ? c.updatedAt : max),
        stack.updatedAt,
      ),
    };
  }

  private toComposedGroup(
    install: CatalogInstallEntity,
    components: ApplicationEntity[],
    dtoById: Map<string, ApplicationResponseDto>,
  ): ApplicationGroupDto {
    const primary = this.pickPrimary(install, components);
    const dtos = components.map((c) => {
      const dto = dtoById.get(c.id) ?? this.applicationService.toResponseDto(c);
      dto.composedAppName = install.displayName;
      dto.isPrimary = c.id === primary?.id;
      return dto;
    });
    const primaryDto = primary ? dtoById.get(primary.id) : undefined;
    return {
      id: install.id,
      type: ApplicationGroupType.COMPOSED,
      name: install.displayName,
      slug: install.slug,
      status: this.aggregateStatus(components.map((c) => c.status)),
      category: (primary ?? components[0]).category,
      clusterId: install.clusterId,
      url: this.urlOf(install, components, dtoById),
      internalUrl: primaryDto?.internalUrl,
      catalogSlug: install.definition?.slug,
      catalogInstallId: install.id,
      setupUnfinished: canResume(install),
      primaryComponentId: primary?.id,
      componentCount: components.length,
      replicas: totalReplicas(dtos),
      components: dtos,
      createdAt: install.createdAt,
      updatedAt: components.reduce(
        (max, c) => (c.updatedAt > max ? c.updatedAt : max),
        install.updatedAt,
      ),
    };
  }

  private toStandaloneGroup(
    app: ApplicationEntity,
    enriched?: ApplicationResponseDto,
  ): ApplicationGroupDto {
    const dto = enriched ?? this.applicationService.toResponseDto(app);
    return {
      id: app.id,
      type: ApplicationGroupType.STANDALONE,
      name: app.name,
      slug: app.slug,
      status: app.status,
      category: app.category,
      clusterId: app.clusterId,
      url: dto.url,
      internalUrl: dto.internalUrl,
      catalogSlug: dto.catalogSlug,
      catalogInstallId: dto.catalogInstallId,
      componentCount: 1,
      replicas: totalReplicas([dto]),
      components: [dto],
      createdAt: app.createdAt,
      updatedAt: app.updatedAt,
    };
  }

  /**
   * resolvedFqdn is stamped on the install as soon as the endpoint row exists,
   * well before anything serves that name — so the link follows the primary
   * component's endpoint, not the stored hostname.
   */
  private urlOf(
    install: CatalogInstallEntity,
    components: ApplicationEntity[],
    dtoById: Map<string, ApplicationResponseDto>,
  ): string | undefined {
    const primary = this.pickPrimary(install, components);
    const serving =
      !!primary &&
      dtoById.get(primary.id)?.endpointStatus === ReconciliationStatus.IN_SYNC;
    return serving && install.resolvedFqdn
      ? `https://${install.resolvedFqdn}`
      : undefined;
  }

  private pickPrimary(
    install: CatalogInstallEntity,
    components: ApplicationEntity[],
  ): ApplicationEntity | undefined {
    return pickPrimaryComponent(install.resolvedFqdn, components);
  }

  private aggregateStatus(statuses: ApplicationStatus[]): ApplicationStatus {
    for (const candidate of STATUS_SEVERITY) {
      if (statuses.includes(candidate)) return candidate;
    }
    return ApplicationStatus.RUNNING;
  }
}

function totalReplicas(
  components: Array<{ replicas?: number | null }>,
): number | null {
  const counted = components.filter((c) => typeof c.replicas === 'number');
  return counted.length
    ? counted.reduce((sum, c) => sum + (c.replicas as number), 0)
    : null;
}
