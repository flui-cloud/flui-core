import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import type { CopyAnswers } from '../core/copy-remap.core';
import { chooseVersions } from '../core/copy-versions.core';
import { dataKeysOf } from '../core/data-keys.core';
import { isWanted } from '../core/stack-instance-state.core';
import { RealDataTarget } from '../data/real/real-data-check.service';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { StackCopyService } from '../services/stack-copy.service';
import {
  STACK_INSTANCE_OF_FORK_CODE,
  STACK_INSTANCE_OPEN_CODE,
  instanceLeaving,
  instanceNotFound,
  stackConflict,
} from '../stack-errors';

/** A temporary instance as the place real data would be copied into, once it may be. */
@Injectable()
export class InstanceTargetsService {
  constructor(
    private readonly instances: StackInstancesRepository,
    private readonly copies: StackCopyService,
    private readonly encryption: EncryptionService,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
  ) {}

  async of(
    instance: StackInstanceEntity,
    projectId: string,
  ): Promise<RealDataTarget> {
    const { id } = instance;
    if (!isWanted(instance.state)) throw instanceLeaving();
    if (instance.origin?.pullRequest?.fork) {
      throw stackConflict(
        STACK_INSTANCE_OF_FORK_CODE,
        'This temporary instance runs code of another repository, so real data is never copied into it.',
      );
    }
    if (instance.settings?.signIn === false) {
      throw stackConflict(
        STACK_INSTANCE_OPEN_CODE,
        'Anybody can open the addresses of this temporary instance without a sign-in, so real data is never copied into it. Make another one with the data of the original.',
      );
    }
    const { snapshotSealed, answersSealed } = await this.instances.sealedOf(id);
    if (!snapshotSealed) throw instanceNotFound();
    const snapshot = this.copies.unseal(snapshotSealed);
    const answers: CopyAnswers = answersSealed
      ? JSON.parse(this.encryption.decrypt(answersSealed))
      : {};
    const applications = await this.applications.find({
      where: { stackInstanceId: id, deletedAt: IsNull() },
    });
    return {
      snapshot,
      versions: chooseVersions(snapshot, instance.versions).versions,
      projectId,
      clusterId: instance.clusterId,
      dependencyChoices: instance.dependencyChoices,
      made: {
        applications,
        carries: dataKeysOf(snapshot).filter(
          (k) => answers[k.component]?.[k.variable]?.use === 'source',
        ),
        hasData: (await this.instances.dataOf(id))?.real?.state !== 'cleared',
      },
    };
  }
}
