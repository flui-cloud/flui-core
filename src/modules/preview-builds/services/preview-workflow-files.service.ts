import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { GitBuildSourceConfig } from '../../applications/interfaces/source-config.interface';
import { ApplicationSourceDeployService } from '../../applications/services/application-source-deploy.service';
import { ApplicationWorkflowService } from '../../applications/services/application-workflow.service';
import {
  fluiImageName,
  forkImagesOf,
  previewImagesOf,
} from '../../flui-registry/registry-image';
import { FluiRegistryPublisherService } from '../../flui-registry/services/flui-registry-publisher.service';
import { assertWorkflowValues } from '../../repositories/utils/workflow-values';
import { forkWorkflow } from '../core/fork-workflow.core';
import {
  previewPackageOf,
  previewWorkflow,
  previewWorkflowFileName,
} from '../core/preview-workflow.core';
import { pathOf, secretsOf } from '../core/preview-workflow-files.core';
import type { PreviewRepository, RepositoryIdentity } from './github-asking';
import type { PreviewWorkflowChoice } from './preview-workflows.service';

/** The files that build previews, written for one application as its flui.yaml has it now. */
@Injectable()
export class PreviewWorkflowFilesService {
  constructor(
    private readonly source: ApplicationSourceDeployService,
    private readonly builds: ApplicationWorkflowService,
    private readonly registry: FluiRegistryPublisherService,
    private readonly config: ConfigService,
  ) {}

  async render(
    app: ApplicationEntity,
    repository: PreviewRepository,
    now: RepositoryIdentity,
    { automatic = false }: PreviewWorkflowChoice,
  ) {
    const source = app.sourceConfig as GitBuildSourceConfig;
    const branch = now.defaultBranch;
    const manifest = await this.source.readManifestAtCommit(
      app.id,
      source.branch || branch,
    );
    const paths = manifest && this.source.resolveBuildPaths(manifest);
    const buildArgs = manifest?.build?.args;
    const dockerfile = paths?.dockerfile ?? source.dockerfile ?? 'Dockerfile';
    const context = paths?.context ?? source.subPath ?? '.';
    assertWorkflowValues({
      dockerfile,
      context,
      subPath: source.subPath,
      buildArgs,
    });
    const registryHost = await this.registry.currentHost();
    const imageName = registryHost
      ? fluiImageName(registryHost, previewImagesOf(app.id))
      : `ghcr.io/${now.owner.toLowerCase()}/${previewPackageOf(now.name, app.id)}`;
    const reports = !this.builds.isBackendPollingOnly();
    return {
      repository: now.fullName,
      branch,
      path: pathOf(previewWorkflowFileName(app.slug)),
      imageName,
      registryHost,
      secrets: secretsOf({ slug: app.slug, registryHost }),
      workflowYaml: previewWorkflow({
        appSlug: app.slug,
        applicationId: app.id,
        stackId: app.stackId,
        repositoryId: now.id,
        reportUrl: `${this.config.get<string>('WEBHOOK_BASE_URL') ?? ''}/api/v1/webhooks/github-previews`,
        imageName,
        registryHost,
        dockerfile,
        context,
        subPath: source.subPath,
        buildArgs,
        automatic,
        reports,
      }),
      forksYaml: registryHost
        ? forkWorkflow({
            appSlug: app.slug,
            repositoryId: now.id,
            imageName: fluiImageName(registryHost, forkImagesOf(app.id)),
            registryHost,
            dockerfile,
            context,
            buildArgs,
          })
        : null,
    };
  }
}
