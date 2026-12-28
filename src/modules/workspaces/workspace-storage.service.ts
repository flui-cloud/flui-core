import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThan, Not, Repository } from 'typeorm';
import { NodeStorageQuotaService } from '../infrastructure/clusters/services/node-storage-quota.service';
import { WorkspaceEntity } from './entities/workspace.entity';
import { HOME_GB, WORKSPACE_STATUS } from './workspaces.core';

const GB = 1_024 ** 3;

/**
 * Holds a Workspace to the size it was given. The size written on a volume is
 * not a limit on a server's own disk, so without this one person could fill it
 * for every application there. Where the disk cannot hold anybody to a size,
 * that is written down and shown to whoever runs the installation.
 */
@Injectable()
export class WorkspaceStorageService {
  private readonly logger = new Logger(WorkspaceStorageService.name);

  constructor(
    @InjectRepository(WorkspaceEntity)
    private readonly workspaces: Repository<WorkspaceEntity>,
    private readonly quotas: NodeStorageQuotaService,
  ) {}

  /** The folders are there only once it has started, so this follows a start. */
  async hold(workspace: WorkspaceEntity): Promise<void> {
    if (workspace.sizeHeld === null) await this.holdAll([workspace]);
  }

  /** Servers are replaced and disks change, so what holds is asked again. */
  @Cron(CronExpression.EVERY_HOUR)
  async keep(): Promise<void> {
    await this.holdAll(
      await this.workspaces.findBy({
        status: Not(WORKSPACE_STATUS.DELETING),
        generation: MoreThan(0),
      }),
    );
  }

  private async holdAll(all: WorkspaceEntity[]): Promise<void> {
    for (const clusterId of new Set(all.map((w) => w.clusterId))) {
      const here = all.filter((w) => w.clusterId === clusterId);
      try {
        const { nodes } = await this.quotas.reconcile(
          clusterId,
          here.map((w) => ({
            namespace: w.namespace,
            bytes: (w.filesGb + HOME_GB) * GB,
          })),
        );
        const held = new Set(
          nodes
            .flatMap((n) => n.tenancies)
            .filter((t) => t.limitBytes > 0 && t.usedBytes > 0)
            .map((t) => t.namespace),
        );
        for (const sizeHeld of [true, false]) {
          const ids = here
            .filter((w) => held.has(w.namespace) === sizeHeld)
            .map((w) => w.id);
          if (ids.length) {
            await this.workspaces.update({ id: In(ids) }, { sizeHeld });
          }
        }
      } catch (error) {
        this.logger.warn(
          `The sizes of the Workspaces on ${clusterId} were not held: ${String(error)}`,
        );
      }
    }
  }
}
