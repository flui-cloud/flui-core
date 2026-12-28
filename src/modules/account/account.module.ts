import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerModule } from '@nestjs/throttler';
import { sharedThrottlerStorage } from '../../common/throttling/redis-throttler.storage';
import { UserEntity } from '../auth/entities/user.entity';
import { AuthModule } from '../auth/auth.module';
import { IamModule } from '../iam/iam.module';
import { OidcAccountClient } from '../oidc/services/oidc-account.client';
import { WebSessionModule } from '../auth/web-session/web-session.module';
import { PushModule } from '../push/push.module';
import { AccountSessionsController } from './account-sessions.controller';
import { AccountController } from './account.controller';
import { DeviceSetupController } from './device-setup/device-setup.controller';
import { DeviceSetupService } from './device-setup/device-setup.service';
import { AccountService } from './account.service';

@Module({
  imports: [
    HttpModule.register({ timeout: 10000 }),
    TypeOrmModule.forFeature([UserEntity]),
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60000, limit: 100 }],
      storage: sharedThrottlerStorage(),
    }),
    IamModule,
    AuthModule,
    WebSessionModule,
    PushModule,
  ],
  controllers: [
    AccountSessionsController,
    AccountController,
    DeviceSetupController,
  ],
  providers: [OidcAccountClient, AccountService, DeviceSetupService],
})
export class AccountModule {}
