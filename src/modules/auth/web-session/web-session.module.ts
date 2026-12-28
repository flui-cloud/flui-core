import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EncryptionModule } from '../../shared/encryption/encryption.module';
import { UserEntity } from '../entities/user.entity';
import { resolveJwtSecret } from '../utils/jwt-secret.util';
import { SignInProviderClient } from './sign-in-provider.client';
import { WebSessionEntity, WebSignInEntity } from './web-session.entity';
import { LiveSocketsService } from './live-sockets.service';
import { WebSessionEvents } from './web-session.events';
import { WebSessionMiddleware } from './web-session.middleware';
import { WebSessionService } from './web-session.service';

@Module({
  imports: [
    ConfigModule,
    EncryptionModule,
    TypeOrmModule.forFeature([WebSessionEntity, WebSignInEntity, UserEntity]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        secret: resolveJwtSecret(config),
        signOptions: { expiresIn: '15m', algorithm: 'HS256' },
      }),
      inject: [ConfigService],
    }),
  ],
  providers: [
    WebSessionService,
    WebSessionEvents,
    SignInProviderClient,
    LiveSocketsService,
  ],
  exports: [WebSessionService, WebSessionEvents, LiveSocketsService],
})
export class WebSessionModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(WebSessionMiddleware).forRoutes('{*path}');
  }
}
