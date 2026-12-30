import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import { sharedThrottlerStorage } from '../../common/throttling/redis-throttler.storage';
import { WebSessionModule } from '../auth/web-session/web-session.module';
import { InboxItemEntity } from '../inbox/entities/inbox-item.entity';
import { InboxModule } from '../inbox/inbox.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { ApplicationsModule } from '../applications/applications.module';
import { ObservabilityModule } from '../observability/observability.module';
import { NotificationChoiceEntity } from './notification-choice.entity';
import { NotificationChoicesService } from './notification-choices.service';
import { NotificationTopicEntity } from './notification-topic.entity';
import { NotificationTopicsController } from './notification-topics.controller';
import { NotificationTopicsService } from './notification-topics.service';
import { PushDeviceEntity } from './push-device.entity';
import { PushSender } from './push-sender';
import { PushController } from './push.controller';
import { PushService } from './push.service';

@Module({
  imports: [
    ApplicationsModule,
    EncryptionModule,
    InboxModule,
    ObservabilityModule,
    WebSessionModule,
    TypeOrmModule.forFeature([
      PushDeviceEntity,
      InboxItemEntity,
      NotificationChoiceEntity,
      NotificationTopicEntity,
    ]),
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60000, limit: 100 }],
      storage: sharedThrottlerStorage(),
    }),
  ],
  controllers: [NotificationTopicsController, PushController],
  providers: [
    PushService,
    PushSender,
    NotificationChoicesService,
    NotificationTopicsService,
  ],
  exports: [PushService],
})
export class PushModule {}
