import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClusterEntity } from '../clusters/entities/cluster.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { SharedInfrastructureModule } from '../shared/shared-infrastructure.module';
import { EncryptionModule } from '../../shared/encryption/encryption.module';
import { EgressPolicyService } from './egress-policy.service';
import { StackInstanceEntity } from '../../stacks/entities/stack-instance.entity';
import { VNetSubnetEntity } from '../vnets/entities/vnet-subnet.entity';
import { ServerNameEntity } from './entities/server-name.entity';
import { InstallationAddressesService } from './installation-addresses.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ClusterEntity,
      ApplicationEntity,
      ServerNameEntity,
      StackInstanceEntity,
      VNetSubnetEntity,
    ]),
    SharedInfrastructureModule,
    EncryptionModule,
  ],
  providers: [EgressPolicyService, InstallationAddressesService],
  exports: [EgressPolicyService, InstallationAddressesService],
})
export class EgressModule {}
