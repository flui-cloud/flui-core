import { Module } from '@nestjs/common';
import { InstanceReferencesService } from './services/instance-references.service';
import { StackMembershipService } from './services/stack-membership.service';

/**
 * Apart from StacksModule so that whoever creates applications can record the
 * stack they belong to, and read the names inside an instance, without
 * importing what reads and authorises stacks.
 */
@Module({
  providers: [StackMembershipService, InstanceReferencesService],
  exports: [StackMembershipService, InstanceReferencesService],
})
export class StackMembershipModule {}
