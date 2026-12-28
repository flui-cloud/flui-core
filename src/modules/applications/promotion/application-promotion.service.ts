import {
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import {
  ceilingRefusal,
  ceilingWithholds,
} from '../../auth/utils/credential-ceiling.util';
import { FluiRegistryClientService } from '../../flui-registry/services/flui-registry-client.service';
import { RegistryImageCopyService } from '../../flui-registry/services/registry-image-copy.service';
import { isFluiImageRef } from '../../flui-registry/registry-image';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { ClustersService } from '../../infrastructure/clusters/clusters.service';
import { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { ServerArchitecture } from '../../providers/core/catalogue/server-architecture';
import { RepositoryEntity } from '../../repositories/entities/repository.entity';
import { RepositoriesRepository } from '../../repositories/repositories/repositories.repository';
import {
  fluiWorkflowFileName,
  GitHubWorkflowService,
} from '../../repositories/services/github-workflow.service';
import { AppRevisionResponseDto } from '../dto/application-response.dto';
import {
  PromoteApplicationDto,
  PromotionPreviewDto,
} from '../dto/application-promotion.dto';
import { AppRevisionEntity } from '../entities/app-revision.entity';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { PromotedFrom } from '../interfaces/promoted-from.interface';
import { GitBuildSourceConfig } from '../interfaces/source-config.interface';
import { AppRevisionsRepository } from '../repositories/app-revisions.repository';
import { ApplicationsRepository } from '../repositories/applications.repository';
import { ApplicationAccessService } from '../services/application-access.service';
import { ApplicationDeployService } from '../services/application-deploy.service';
import {
  KEPT_BY_AN_IMAGE,
  settingsThatDiffer,
} from '../services/revision-configuration.core';
import { RevisionRecordService } from '../services/revision-record.service';
import { digestIn, pinnedTo, withoutDigest } from '../utils/image-digest.util';
import { githubUserOf } from '../utils/reported-runs';
import { BuildValues, buildValuesIn, unknown } from './build-values.core';
import {
  ImageInspectionService,
  InspectedImage,
} from './image-inspection.service';
import {
  confirmationOf,
  copiedRef,
  promotedTag,
  PromotionFacts,
  PromotionRefusal,
  PromotionSides,
  refusalsAfterLooking,
  refusalsOf,
  tagIn,
  warningsOf,
} from './promotion.core';
import { ReleaseCandidate } from './release-candidate.core';
import { ReleaseCandidateService } from './release-candidate.service';
import { byCodeUnit } from '../../../common/utils/by-code-unit.util';

interface Plan {
  sides: PromotionSides;
  revision: AppRevisionEntity | null;
  facts: PromotionFacts | null;
  refusals: PromotionRefusal[];
  confirmation: PromotionRefusal | null;
}

/**
 * Releases on one application the very image another one ran, found by its
 * content. Only the image goes over; the release itself is the ordinary one,
 * so its history and the way back are those of any other.
 */
@Injectable()
export class ApplicationPromotionService {
  private readonly logger = new Logger(ApplicationPromotionService.name);

  constructor(
    private readonly applications: ApplicationsRepository,
    private readonly revisions: AppRevisionsRepository,
    private readonly repositories: RepositoriesRepository,
    private readonly access: ApplicationAccessService,
    private readonly deploys: ApplicationDeployService,
    private readonly record: RevisionRecordService,
    private readonly github: GitHubWorkflowService,
    private readonly inspection: ImageInspectionService,
    private readonly registry: FluiRegistryClientService,
    private readonly copies: RegistryImageCopyService,
    private readonly candidates: ReleaseCandidateService,
    @Inject(forwardRef(() => ClustersService))
    private readonly clusters: ClustersService,
  ) {}

  /** Access to the destination is asked by the route. */
  async preview(
    user: AuthenticatedUser,
    targetId: string,
    sourceId: string,
    revisionNumber?: number,
  ): Promise<PromotionPreviewDto> {
    const plan = await this.plan(user, targetId, sourceId, revisionNumber);
    const { source, target, revision, digest } = plan.sides;
    const now = await this.runningOn(target);
    const variables = differentVariables(source, target);
    return {
      possible: plan.refusals.length === 0,
      from: {
        id: source.id,
        name: source.name,
        version: revision && {
          revisionNumber: revision.revisionNumber,
          digest,
          commitSha: plan.revision.commitSha ?? null,
        },
      },
      to: { id: target.id, name: target.name, version: now },
      refusals: plan.refusals,
      confirmation: plan.confirmation,
      warnings: plan.facts
        ? warningsOf(plan.sides, plan.facts, {
            digest: now?.digest ?? null,
            missingVariables: variables.variablesOnlyOnSource,
          })
        : [],
      keeps: KEPT_BY_AN_IMAGE,
      differences: {
        ...variables,
        settings: settingsThatDiffer(source, target),
      },
      alsoToRelease: plan.refusals.length
        ? []
        : (plan.sides.candidate?.others ?? []).map(({ from, to }) => ({
            fromApplicationId: from.id,
            applicationId: to.id,
            name: to.name,
          })),
    };
  }

  /** Access to the destination is asked by the route. */
  async promote(
    user: AuthenticatedUser,
    targetId: string,
    sourceId: string,
    dto: PromoteApplicationDto,
  ): Promise<InfrastructureOperationEntity> {
    const plan = await this.plan(user, targetId, sourceId, dto.revisionNumber);
    const { source, target, digest } = plan.sides;
    if (!plan.sides.mayTake) {
      throw new ForbiddenException(plan.refusals[0]);
    }
    if (plan.refusals.length) {
      throw new ConflictException({
        code: plan.refusals[0].code,
        message: plan.refusals.map((r) => r.message).join(' '),
        refusals: plan.refusals,
      });
    }
    if (dto.digest && dto.digest !== digest) {
      throw new ConflictException({
        code: 'VERSION_CHANGED',
        message: `${source.name} runs another image than the one you were shown. Look at the preview again before promoting it.`,
      });
    }
    if (plan.confirmation && !dto.acceptUnknownBuildValues) {
      throw new ConflictException(plan.confirmation);
    }

    const promotedFrom: PromotedFrom = {
      applicationId: source.id,
      revisionNumber: plan.revision.revisionNumber,
      commitSha: plan.revision.commitSha ?? null,
      digest,
      buildValues: plan.confirmation ? 'unknown' : 'none',
      ...(plan.sides.candidate
        ? { temporaryInstance: plan.sides.candidate.code }
        : {}),
    };
    const imageRef = await this.imageFor(plan.sides);
    this.logger.log(
      `Promoting ${digest} from ${source.slug} (revision ${promotedFrom.revisionNumber}) to ${target.slug}`,
    );
    return this.deploys.deploy(target.id, { imageRef }, user.userId, {
      promotedFrom,
      expectedGeneration: target.desiredImageGeneration ?? 0,
    });
  }

  /** Adds the name of where a version came from, for whoever may see that application. */
  async nameOrigins(
    user: AuthenticatedUser,
    revisions: AppRevisionResponseDto[],
  ): Promise<AppRevisionResponseDto[]> {
    const ids = revisions.flatMap((r) => r.promotedFrom?.applicationId ?? []);
    if (!ids.length || ceilingWithholds(user, IAM_PERMISSION.APP_READ)) {
      return revisions;
    }
    const readable = await this.access.filterReadable(
      user,
      await this.applications.findByIdsLite([...new Set(ids)]),
    );
    const names = new Map(readable.map((app) => [app.id, app.name]));
    for (const { promotedFrom } of revisions) {
      if (!promotedFrom) continue;
      promotedFrom.applicationName = names.get(promotedFrom.applicationId);
    }
    return revisions;
  }

  private async plan(
    user: AuthenticatedUser,
    targetId: string,
    sourceId: string,
    asked?: number,
  ): Promise<Plan> {
    const source = await this.sourceSeenBy(user, sourceId);
    const target = await this.applications.findByIdLite(targetId);
    if (!target) throw noSuchApplication(targetId);

    const revision = await this.versionOf(source, asked);
    const [imageRef, configuration, own, to] = await Promise.all([
      revision && this.record.imageOf(source, revision),
      revision && this.record.configurationAt(revision.id).catch(() => null),
      this.repositoryOf(source),
      this.repositoryOf(target),
    ]);
    const mayTake = await this.mayTakeFrom(user, source);
    const digest = digestIn(imageRef);
    const candidate = await this.candidateFor(user, source, target, {
      revisionId: revision?.id ?? null,
      digest,
    });
    // Whoever asked for the instance need not be the one who connected the repository.
    const from =
      own ?? (candidate && sameRepositoryId(source, target) ? to : null);
    const sides: PromotionSides = {
      source,
      target,
      mayTake,
      revision,
      asked,
      digest,
      candidate,
      sourceRepository: from?.repositoryFullName ?? null,
      targetRepository: to?.repositoryFullName ?? null,
      sourcePort: (configuration ? configuration.port : source.port) ?? null,
    };
    const refusals = refusalsOf(sides);
    if (refusals.length) {
      return { sides, revision, facts: null, refusals, confirmation: null };
    }

    const [buildValues, image, servers] = await Promise.all([
      candidate?.ownBuild
        ? ({ state: 'none' } as const)
        : this.buildValuesOf(source, revision, from),
      this.imageOf(sides),
      this.serversOf(target),
    ]);
    const facts = { buildValues, image, servers };
    return {
      sides,
      revision,
      facts,
      refusals: refusalsAfterLooking(sides, facts),
      confirmation: confirmationOf(sides, facts),
    };
  }

  private async candidateFor(
    user: AuthenticatedUser,
    source: ApplicationEntity,
    target: ApplicationEntity,
    version: { revisionId: string | null; digest: string | null },
  ): Promise<ReleaseCandidate | null> {
    const found = await this.candidates.about(
      source,
      target,
      version.revisionId,
      version.digest,
    );
    if (!found?.others.length) return found;
    const seen = new Set(
      (
        await this.access.filterReadable(
          user,
          found.others.flatMap(({ from, to }) => [from, to]),
        )
      ).map((app) => app.id),
    );
    return {
      ...found,
      others: found.others.filter(
        ({ from, to }) => seen.has(from.id) && seen.has(to.id),
      ),
    };
  }

  /** One that is hidden from the caller is answered like one that does not exist. */
  private async sourceSeenBy(
    user: AuthenticatedUser,
    id: string,
  ): Promise<ApplicationEntity> {
    if (ceilingWithholds(user, IAM_PERMISSION.APP_READ)) {
      throw new ForbiddenException(
        ceilingRefusal(IAM_PERMISSION.APP_READ, user),
      );
    }
    const source = await this.applications.findByIdLite(id);
    if (
      !source ||
      !(await this.access.can(user, IAM_PERMISSION.APP_READ, source))
    ) {
      throw noSuchApplication(id);
    }
    return source;
  }

  /** An image holds the code: whoever only looks at an application must not get it this way. */
  private async mayTakeFrom(
    user: AuthenticatedUser,
    source: ApplicationEntity,
  ): Promise<boolean> {
    return (
      !ceilingWithholds(user, IAM_PERMISSION.APP_DEPLOY) &&
      (await this.access.can(user, IAM_PERMISSION.APP_DEPLOY, source))
    );
  }

  private async versionOf(
    app: ApplicationEntity,
    revisionNumber?: number,
  ): Promise<AppRevisionEntity | null> {
    if (revisionNumber) {
      return this.revisions.findByApplicationIdAndRevisionNumber(
        app.id,
        revisionNumber,
      );
    }
    return app.currentRevisionId
      ? this.revisions.findById(app.currentRevisionId)
      : null;
  }

  private async runningOn(app: ApplicationEntity) {
    const revision = await this.versionOf(app);
    if (!revision) return null;
    return {
      revisionNumber: revision.revisionNumber ?? null,
      digest: revision.imageDigest ?? digestIn(revision.imageRef),
      commitSha: revision.commitSha ?? null,
    };
  }

  private async repositoryOf(
    app: ApplicationEntity,
  ): Promise<RepositoryEntity | null> {
    if (app.sourceType !== ApplicationSourceType.GIT_BUILD) return null;
    const { repositoryId } = (app.sourceConfig ?? {}) as GitBuildSourceConfig;
    return repositoryId
      ? this.repositories.findOwnedById(repositoryId, app.userId)
      : null;
  }

  private async buildValuesOf(
    app: ApplicationEntity,
    revision: AppRevisionEntity,
    repository: RepositoryEntity | null,
  ): Promise<BuildValues> {
    const earlier = revision.changeMetadata?.promotedFrom as
      | PromotedFrom
      | undefined;
    if (earlier) {
      return earlier.buildValues === 'none'
        ? { state: 'none' }
        : unknown('it was not known either when it was promoted there');
    }
    if (app.sourceType !== ApplicationSourceType.GIT_BUILD) {
      return unknown('it was not built by Flui');
    }
    if (!repository || !revision.buildId || !revision.commitSha) {
      return unknown('the build it came from is not on record');
    }
    try {
      const workflow = await this.github.readWorkflow(
        githubUserOf(app, repository),
        repository.owner,
        repository.repositoryName,
        revision.commitSha,
        { appId: app.id, workflowFileName: fluiWorkflowFileName(app.slug) },
      );
      return workflow
        ? buildValuesIn(workflow)
        : unknown('its commit has no workflow written by Flui');
    } catch (err) {
      this.logger.warn(
        `Workflow of ${app.slug} at ${revision.commitSha} not read: ${(err as Error).message}`,
      );
      return unknown('GitHub did not say how it was built');
    }
  }

  private imageOf({
    source,
    target,
    revision,
    digest,
  }: PromotionSides): Promise<InspectedImage> {
    return isFluiImageRef(revision.imageRef, source.imageRegistryHost)
      ? this.inspection.onFluiRegistry(source.id, digest)
      : this.inspection.asPulledBy(target, revision.imageRef, digest);
  }

  private async serversOf(
    app: ApplicationEntity,
  ): Promise<(ServerArchitecture | null)[] | null> {
    const servers = await this.clusters
      .liveNodeFacts(app.clusterId)
      .catch(() => null);
    if (!servers) return null;
    return [...servers]
      .filter(([name, { takesNewApps }]) =>
        app.dedicatedNodeName ? name === app.dedicatedNodeName : takesNewApps,
      )
      .map(([, { architecture }]) => architecture);
  }

  /**
   * On the instance's own registry the destination gets a copy in its own
   * repository. Its tag makes it a version like any other there, so one that
   * is never released goes with the registry's ordinary cleanup.
   */
  private async imageFor(sides: PromotionSides): Promise<string> {
    const { source, target, revision, digest } = sides;
    const host = source.imageRegistryHost;
    if (!isFluiImageRef(revision.imageRef, host)) {
      return pinnedTo(withoutDigest(revision.imageRef), digest);
    }
    try {
      const tag = await this.freeTag(target.id, revision.imageRef, digest);
      await this.copies.copy({ from: source.id, to: target.id, digest, tag });
      return pinnedTo(copiedRef(host, target.id, tag), digest);
    } catch (err) {
      this.logger.warn(
        `${digest} not copied from ${source.slug} to ${target.slug}: ${(err as Error).message}`,
      );
      const image = await this.inspection.onFluiRegistry(source.id, digest);
      if (image.state === 'gone') {
        const [gone] = refusalsAfterLooking(sides, {
          image,
          buildValues: { state: 'none' },
          servers: null,
        });
        throw new ConflictException(gone);
      }
      throw new ServiceUnavailableException(
        `The image could not be copied for ${target.name}, so nothing was released. Try again in a moment.`,
      );
    }
  }

  /** A tag that means something else there keeps its meaning. */
  private async freeTag(
    targetId: string,
    imageRef: string,
    digest: string,
  ): Promise<string> {
    const tag = tagIn(imageRef);
    if (!tag) return promotedTag(digest);
    const taken = await this.registry.digestOfTag(targetId, tag);
    return !taken || taken === digest ? tag : promotedTag(digest);
  }
}

function sameRepositoryId(a: ApplicationEntity, b: ApplicationEntity): boolean {
  const idOf = ({ sourceConfig }: ApplicationEntity) =>
    (sourceConfig as GitBuildSourceConfig | undefined)?.repositoryId;
  return !!idOf(a) && idOf(a) === idOf(b);
}

function noSuchApplication(id: string): NotFoundException {
  return new NotFoundException(`Application ${id} not found`);
}

function differentVariables(
  source: ApplicationEntity,
  target: ApplicationEntity,
): { variablesOnlyOnSource: string[]; variablesOnlyHere: string[] } {
  const names = (app: ApplicationEntity) => (app.env ?? []).map((e) => e.name);
  const without = (a: string[], b: string[]) =>
    [...new Set(a.filter((name) => !b.includes(name)))].sort(byCodeUnit);
  const [there, here] = [names(source), names(target)];
  return {
    variablesOnlyOnSource: without(there, here),
    variablesOnlyHere: without(here, there),
  };
}
