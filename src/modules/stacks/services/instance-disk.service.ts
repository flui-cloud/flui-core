import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, IsNull } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { FluiStorageClass } from '../../infrastructure/clusters/constants/storage-conventions';
import {
  NodeQuotaResult,
  NodeStorageQuotaService,
} from '../../infrastructure/clusters/services/node-storage-quota.service';
import { REPLICATED_STORAGE_CLASS } from '../../replicated-volumes/replicated-volumes.constants';
import { declaredStorage } from '../core/instance-room.core';
import { WANTED_STATES } from '../core/stack-instance-state.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { STACK_INSTANCE_DISK_CODE, stackConflict } from '../stack-errors';

const MI = 1024 * 1024;

/** Why a ceiling on what is written cannot hold on these servers; null when it can. */
export function diskRefusal(nodes: NodeQuotaResult[]): string | null {
  if (nodes.length === 0) return 'no server of it answered';
  const without = nodes.find((n) => !n.supported);
  if (without) {
    return `the disk of ${without.node} cannot stop a volume at a size`;
  }
  // Each server counts what is on its own disk, so two would allow it twice.
  return nodes.length > 1
    ? `it has ${nodes.length} servers, and each one only counts what is on its own disk`
    : null;
}

/**
 * The bytes a temporary instance may write. Asked for only when its limits
 * say they must hold: the size of a volume alone stops nothing.
 */
@Injectable()
export class InstanceDiskService {
  private readonly logger = new Logger(InstanceDiskService.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly quotas: NodeStorageQuotaService,
  ) {}

  async assertCanHold(clusterId: string): Promise<void> {
    const { nodes } = await this.quotas.reconcile(clusterId, []);
    const refusal = diskRefusal(nodes);
    if (!refusal) return;
    throw stackConflict(
      STACK_INSTANCE_DISK_CODE,
      `Temporary instances must have a disk limit that holds, and this cluster cannot give one: ${refusal}. Choose another cluster, or let the limit count only the sizes volumes ask for.`,
    );
  }

  /**
   * Brings the ceiling to the volumes there are now. Safe to call again, and it
   * has to be: a volume made since is not under it, and a server that joined
   * ends it. The first time is once the volumes exist, before the instance is
   * said to be ready. Null when the ceiling is in force, or when none was asked
   * for; otherwise why it is not.
   */
  async hold(instance: StackInstanceEntity): Promise<string | null> {
    const held = await this.enforce(instance.clusterId, [instance]);
    return held.get(instance.id) ?? null;
  }

  /**
   * The same for every instance of a cluster that must be held, with one look
   * at its disks: what a periodic check calls. By instance, null or the reason.
   */
  async check(clusterId: string): Promise<Map<string, string | null>> {
    const instances = await this.db.manager.find(StackInstanceEntity, {
      where: { clusterId, state: In(WANTED_STATES) },
    });
    return this.enforce(clusterId, instances);
  }

  private async enforce(
    clusterId: string,
    instances: StackInstanceEntity[],
  ): Promise<Map<string, string | null>> {
    const asked = instances.filter((i) => i.ceiling?.diskMustHold);
    if (asked.length === 0) return new Map();
    const apps = await this.db.manager.find(ApplicationEntity, {
      where: {
        stackInstanceId: In(asked.map((i) => i.id)),
        deletedAt: IsNull(),
      },
    });
    const wanted = asked.map((instance) => {
      const own = apps.filter((a) => a.stackInstanceId === instance.id);
      return {
        id: instance.id,
        outside: volumeOutside(own),
        namespace: instance.namespace,
        // Zero would mean no ceiling at all.
        bytes: Math.max(
          instance.ceiling.storageMi * MI - replicatedBytes(own),
          MI,
        ),
      };
    });
    const nodes = await this.quotas
      .reconcile(
        clusterId,
        wanted.map(({ namespace, bytes }) => ({ namespace, bytes })),
      )
      .then((done) => done.nodes)
      .catch((error: Error) => {
        this.logger.warn(
          `Disk limits of cluster ${clusterId} not checked: ${error.message}`,
        );
        return null;
      });
    const refusal = nodes
      ? diskRefusal(nodes)
      : 'the cluster does not answer, so the limit could not be checked';
    return new Map(
      wanted.map(({ id, namespace, bytes, outside }) => [
        id,
        refusal ?? outside ?? unconfirmed(nodes[0], namespace, bytes),
      ]),
    );
  }
}

/** The first volume no ceiling reaches: neither on the server's own storage nor a disk of its own. */
function volumeOutside(apps: ApplicationEntity[]): string | null {
  for (const app of apps) {
    const volume = (app.volumes ?? []).find(
      (v) =>
        v.storageClass !== FluiStorageClass.LOCAL &&
        v.storageClass !== REPLICATED_STORAGE_CLASS,
    );
    if (volume) {
      return `the volume ${volume.name} of ${app.slug} is on storage where a limit does not hold`;
    }
  }
  return null;
}

function replicatedBytes(apps: ApplicationEntity[]): number {
  return apps.reduce(
    (total, app) =>
      total +
      declaredStorage({
        ...app,
        volumes: (app.volumes ?? []).filter(
          (v) => v.storageClass === REPLICATED_STORAGE_CLASS,
        ),
      }),
    0,
  );
}

function unconfirmed(
  { node, tenancies }: NodeQuotaResult,
  namespace: string,
  bytes: number,
): string | null {
  const limit = tenancies.find((t) => t.namespace === namespace)?.limitBytes;
  return limit > 0 && limit <= bytes
    ? null
    : `${node} did not confirm the limit`;
}
