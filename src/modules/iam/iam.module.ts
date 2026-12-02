import { GrantNoticeService } from './services/grant-notice.service';
import { GrantNoticeScheduler } from './schedulers/grant-notice.scheduler';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { IamRoleBindingEntity } from './entities/iam-role-binding.entity';
import { IamGroupEntity } from './entities/iam-group.entity';
import { PolicyEngineService } from './services/policy-engine.service';
import { IamService } from './services/iam.service';
import { AccessPolicyService } from './services/access-policy.service';
import { AccessDeltaService } from './services/access-delta.service';
import { POLICY_ENGINE } from './interfaces/policy-engine.interface';
import { IamController } from './controllers/iam.controller';
import { MeController } from './controllers/me.controller';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { UserEntity } from '../auth/entities/user.entity';
import { AccessRequestEntity } from './entities/access-request.entity';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { ProjectEntity } from '../projects/entities/project.entity';
import { AccessRequestService } from './services/access-request.service';
import { AccessRequestsController } from './controllers/access-requests.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      IamRoleBindingEntity,
      IamGroupEntity,
      ApplicationEntity,
      UserEntity,
      AccessRequestEntity,
      ClusterEntity,
      ProjectEntity,
    ]),
  ],
  controllers: [IamController, MeController, AccessRequestsController],
  providers: [
    IamService,
    AccessPolicyService,
    AccessDeltaService,
    { provide: POLICY_ENGINE, useClass: PolicyEngineService },
    GrantNoticeService,
    GrantNoticeScheduler,
    AccessRequestService,
  ],
  exports: [POLICY_ENGINE, IamService, AccessDeltaService],
})
export class IamModule {}
