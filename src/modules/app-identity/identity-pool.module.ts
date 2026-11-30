import { Module } from '@nestjs/common';
import { ApplicationsModule } from '../applications/applications.module';
import { DnsModule } from '../dns/dns.module';
import { EncryptionModule } from '../shared/encryption/encryption.module';
import { IdentityPoolResolver } from './services/identity-pool.resolver';

/** Reaching an identity install's server, shared by user management and its sign-in mail. */
@Module({
  imports: [ApplicationsModule, DnsModule, EncryptionModule],
  providers: [IdentityPoolResolver],
  exports: [IdentityPoolResolver],
})
export class IdentityPoolModule {}
