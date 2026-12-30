import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ObservabilityModule } from '../observability/observability.module';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationsModule } from '../applications/applications.module';
import { ImageRegistryModule } from '../image-registry/image-registry.module';
import { RepositoriesModule } from '../repositories/repositories.module';
import { StacksModule } from '../stacks/stacks.module';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';
import { GitHubAppWebhookService } from './services/github-app-webhook.service';
import { AlertsWebhookService } from './services/alerts-webhook.service';
import { MovingCopiesService } from './services/moving-copies.service';
import { DbMigrationEntity } from '../db-lifecycle/entities/db-migration.entity';
import { AppMigrationEntity } from '../app-migration/entities/app-migration.entity';
import { FluiRegistryModule } from '../flui-registry/flui-registry.module';

@Module({
  imports: [
    FluiRegistryModule,
    ConfigModule,
    TypeOrmModule.forFeature([
      ApplicationEntity,
      DbMigrationEntity,
      AppMigrationEntity,
    ]),
    ApplicationsModule,
    ImageRegistryModule,
    RepositoriesModule,
    ObservabilityModule,
    StacksModule,
  ],
  controllers: [WebhooksController],
  providers: [
    WebhooksService,
    GitHubAppWebhookService,
    AlertsWebhookService,
    MovingCopiesService,
  ],
})
export class WebhooksModule {}
