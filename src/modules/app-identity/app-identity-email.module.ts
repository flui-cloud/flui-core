import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AccessModule } from '../access/access.module';
import { MailModule } from '../mail/mail.module';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { CatalogInstallEntity } from '../catalog/entities/catalog-install.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { AppIdentityEmailProviderEntity } from '../mail/entities/app-identity-email-provider.entity';
import { IdentityPoolModule } from './identity-pool.module';
import { AppIdentityEmailService } from './services/app-identity-email.service';
import {
  AppIdentityEmailController,
  MailIdentityInstallsController,
} from './controllers/app-identity-email.controller';

/**
 * Sign-in mail for identity installs. Its own module so the mail module never
 * has to know about applications, and the catalog never has to know about mail.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      AppIdentityEmailProviderEntity,
      ApplicationEntity,
      ClusterEntity,
      CatalogInstallEntity,
    ]),
    AccessModule,
    MailModule,
    IdentityPoolModule,
  ],
  controllers: [AppIdentityEmailController, MailIdentityInstallsController],
  providers: [AppIdentityEmailService],
  exports: [AppIdentityEmailService],
})
export class AppIdentityEmailModule {}
