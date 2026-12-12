import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TerminalGateway } from './gateways/terminal.gateway';
import { TerminalService } from './services/terminal.service';
import { TerminalFeatureConfig } from './terminal-feature.config';
import { TerminalAvailabilityController } from './terminal-availability.controller';
import { TerminalConnectionManager } from './services/terminal-connection-manager.service';
import { NativeSSHConnectionService } from './services/native-ssh-connection.service';
import { TerminalTargetResolver } from './services/terminal-target.resolver';
import { AccessModule } from '../access/access.module';
import { WsAuthModule } from '../auth/ws-auth.module';
import { IamModule } from '../iam/iam.module';
import { AuditModule } from '../audit/audit.module';
import { ClusterNodeEntity } from '../infrastructure/clusters/entities/cluster-node.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { ServerEntity } from '../infrastructure/servers/entities/server.entity';

@Module({
  imports: [
    AccessModule, // For CertificateSignerService
    WsAuthModule,
    IamModule,
    AuditModule,
    TypeOrmModule.forFeature([ClusterNodeEntity, ClusterEntity, ServerEntity]),
  ],
  controllers: [TerminalAvailabilityController],
  providers: [
    TerminalFeatureConfig,
    TerminalGateway,
    TerminalService,
    TerminalConnectionManager,
    NativeSSHConnectionService,
    TerminalTargetResolver,
  ],
  exports: [TerminalService, NativeSSHConnectionService],
})
export class TerminalModule {}
