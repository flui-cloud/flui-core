import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { StackMembershipModule } from '../stacks/stack-membership.module';
import { ApplicationsModule } from '../applications/applications.module';
import { DnsModule } from '../dns/dns.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { IdentityPoolModule } from './identity-pool.module';
import { AppIdentityEmailModule } from './app-identity-email.module';
import { AppIdentityLinkEntity } from './entities/app-identity-link.entity';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { AppIdentityService } from './services/app-identity.service';
import { AppIdentityController } from './controllers/app-identity.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([AppIdentityLinkEntity, ApplicationEntity]),
    ApplicationsModule,
    StackMembershipModule,
    DnsModule,
    EncryptionModule,
    IdentityPoolModule,
    AppIdentityEmailModule,
  ],
  controllers: [AppIdentityController],
  providers: [AppIdentityService],
  exports: [AppIdentityService, IdentityPoolModule],
})
export class AppIdentityModule {}
