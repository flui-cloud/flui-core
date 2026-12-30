import { Injectable } from '@nestjs/common';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { isStopOpen } from '../data/real/original-stop.core';
import { RealCopyService } from '../data/real/real-copy.service';
import {
  HeldInstance,
  StackInstancesRepository,
} from '../repositories/stack-instances.repository';
import type { Remain, RemovalScope } from './removal-scope';

/** What fills the databases of an instance runs next to the original, so it does not go with the space. */
@Injectable()
export class InstanceCopiesRemoval {
  constructor(
    private readonly instances: StackInstancesRepository,
    private readonly copies: RealCopyService,
    private readonly encryption: EncryptionService,
  ) {}

  /** Repeatable. Throws when the cluster does not answer. */
  async clear(
    { cluster, instance }: RemovalScope,
    held: HeldInstance,
  ): Promise<Remain[]> {
    const data = await this.instances.dataOf(instance.id);
    const goesOn = data?.runs.some((r) => r.kind === 'copy' && !r.closed);
    const isOpen = isStopOpen(data?.real?.stop);
    if (!goesOn && !isOpen) return [];
    const gone = await this.copies.close(
      this.encryption.decrypt(cluster.kubeconfigEncrypted),
      instance.namespace,
      data,
    );
    // Nothing may begin on the original until this says that it is back.
    if (isOpen && !isStopOpen(data.real.stop)) {
      await this.instances.writeData(held, data);
    }
    if (gone) return [];
    return [
      {
        kind: 'copy of data',
        name: instance.code,
        where: cluster.name,
        reason: 'It is being stopped.',
      },
    ];
  }
}
