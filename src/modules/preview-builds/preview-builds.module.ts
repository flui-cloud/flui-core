import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { StackEntity } from '../stacks/entities/stack.entity';
import { AppBuildEntity } from '../app-builds/entities/app-build.entity';
import { ApplicationsModule } from '../applications/applications.module';
import { FluiRegistryModule } from '../flui-registry/flui-registry.module';
import { RepositoriesModule } from '../repositories/repositories.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { PreviewBuildEntity } from './entities/preview-build.entity';
import { PreviewWorkflowEntity } from './entities/preview-workflow.entity';
import { PreviewReportsController } from './preview-reports.controller';
import { DepartedPreviewsService } from './services/departed-previews.service';
import { ForkBuildsService } from './services/fork-builds.service';
import { PreviewBuildProgressService } from './services/preview-build-progress.service';
import { PreviewBuildRowsService } from './services/preview-build-rows.service';
import { PreviewBuildTargetsService } from './services/preview-build-targets.service';
import { PreviewBuildsService } from './services/preview-builds.service';
import { PreviewGithubService } from './services/preview-github.service';
import { PreviewImagesService } from './services/preview-images.service';
import { PreviewPullRequestsService } from './services/preview-pull-requests.service';
import { PreviewWorkflowFilesService } from './services/preview-workflow-files.service';
import { PreviewWorkflowRemovalService } from './services/preview-workflow-removal.service';
import { PreviewWorkflowsService } from './services/preview-workflows.service';
import { PreviewedApplicationsService } from './services/previewed-applications.service';

@Module({
  imports: [
    ConfigModule,
    TypeOrmModule.forFeature([
      PreviewBuildEntity,
      PreviewWorkflowEntity,
      AppBuildEntity,
      StackEntity,
    ]),
    ApplicationsModule,
    RepositoriesModule,
    FluiRegistryModule,
    EncryptionModule,
  ],
  controllers: [PreviewReportsController],
  providers: [
    PreviewBuildsService,
    ForkBuildsService,
    PreviewWorkflowsService,
    PreviewGithubService,
    PreviewImagesService,
    PreviewPullRequestsService,
    PreviewBuildProgressService,
    PreviewBuildRowsService,
    PreviewBuildTargetsService,
    PreviewWorkflowFilesService,
    PreviewWorkflowRemovalService,
    PreviewedApplicationsService,
    DepartedPreviewsService,
  ],
  exports: [
    DepartedPreviewsService,
    PreviewBuildsService,
    PreviewGithubService,
    PreviewWorkflowsService,
    PreviewPullRequestsService,
  ],
})
export class PreviewBuildsModule {}
