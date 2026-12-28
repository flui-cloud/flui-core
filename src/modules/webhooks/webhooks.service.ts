import { timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationBuildWatcherService } from '../applications/services/application-build-watcher.service';
import { GitHubActionsWebhookDto } from './dto/github-actions-webhook.dto';
import { FluiRegistryPublisherService } from '../flui-registry/services/flui-registry-publisher.service';
import {
  isFluiImageRef,
  isOwnFluiImageRef,
} from '../flui-registry/registry-image';

const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * Constant-time, and length-guarded first: `timingSafeEqual` throws when the
 * buffers differ in length, which would turn a wrong-length token into a 500
 * instead of a 401 and leak the length by the difference.
 */
function sameToken(expected: string, presented: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(presented, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Receives what a generated workflow says about the build it just finished.
 * Only who is calling is settled here: what the build is worth is decided with
 * GitHub, in the same place that decides it for builds nobody reported.
 */
@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applicationRepository: Repository<ApplicationEntity>,
    private readonly buildWatcher: ApplicationBuildWatcherService,
    private readonly registry: FluiRegistryPublisherService,
  ) {}

  /**
   * An image on the instance's own registry may only be this application's:
   * the webhook token is shared by every application of a repository, and the
   * reference is whatever the caller posted.
   */
  private assertOwnImage(app: ApplicationEntity, imageRef?: string): void {
    const host = app.imageRegistryHost ?? this.registry.host();
    if (!imageRef || !host) return;
    const onRegistry = isFluiImageRef(imageRef, host);
    if (!onRegistry && !app.imageRegistryHost) return;
    if (!isOwnFluiImageRef(imageRef, host, app.id)) {
      throw new BadRequestException(
        `Image ${imageRef} is not one of this application's images on ${host}`,
      );
    }
  }

  async handleGitHubActionsWebhook(
    token: string,
    dto: GitHubActionsWebhookDto,
  ): Promise<{ received: boolean }> {
    const app = await this.applicationRepository.findOne({
      where: { id: dto.appId },
    });

    // Same refusal for a missing application and a wrong token, so the route
    // cannot be used to ask which application ids exist.
    //
    // Each condition is stated separately because the single `!==` this replaces
    // was fail-OPEN: with no header and an unknown id both sides were
    // `undefined`, the comparison was false, and the request went through on a
    // route that is `@Public()`.
    if (!token || !app?.webhookToken || !sameToken(app.webhookToken, token)) {
      throw new UnauthorizedException('Invalid webhook token');
    }

    this.logger.log(
      `GitHub Actions webhook: appId=${dto.appId} status=${dto.status} branch=${dto.branch}`,
    );

    if (dto.status === 'success') this.assertOwnImage(app, dto.imageRef);

    await this.buildWatcher.handleReportedBuild(app, {
      outcome: dto.status,
      commitSha: dto.commitSha,
      branch: dto.branch,
      imageRef: dto.status === 'success' ? dto.imageRef : null,
      imageDigest: IMAGE_DIGEST.test(dto.imageDigest ?? '')
        ? dto.imageDigest
        : null,
      runId: /^\d+$/.test(dto.runId ?? '') ? dto.runId : null,
      refType:
        dto.refType === 'branch' || dto.refType === 'tag' ? dto.refType : null,
    });
    return { received: true };
  }
}
