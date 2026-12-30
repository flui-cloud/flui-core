import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { instanceTitle } from '../core/instance-removal.core';
import { InstanceRoutesService } from '../addresses/instance-routes.service';
import type { InstanceLimits } from '../core/instance-limits.core';
import {
  networkNow,
  opensToAnybody,
  realDataNeverCame,
  usedByAnybody,
} from '../core/instance-settings.core';
import { waitsForRoom } from '../core/instance-room.core';
import {
  StackInstanceState,
  isWanted,
} from '../core/stack-instance-state.core';
import { networkDto } from '../dto/instance-settings.dto';
import { realDataView } from '../data/real/real-data.core';
import { StackInstanceDto } from '../dto/stack-instance-response.dto';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import {
  LastBackupView,
  lastBackupView,
} from '../last-backup/last-backup-view';
import { isWantedBackup } from '../last-backup/last-backup.core';
import { StackInstancesRepository } from '../repositories/stack-instances.repository';
import { leavingEarlier } from '../previews/leaving-earlier';
import { fallsAsleepAt } from '../sleep/instance-sleep.core';
import {
  StackInstanceAdmissionService,
  isOfFork,
} from './stack-instance-admission.service';

const HOUR = 3_600_000;

type SettingsNow = Pick<
  StackInstanceDto,
  'network' | 'signIn' | 'usedByAnybody'
>;

/** Temporary instances as they are shown, with all that is said of each. */
@Injectable()
export class ShownInstancesService {
  constructor(
    private readonly routes: InstanceRoutesService,
    private readonly admission: StackInstanceAdmissionService,
    @InjectRepository(StackInstanceEntity)
    private readonly rows: Repository<StackInstanceEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly data: StackInstancesRepository,
  ) {}

  /** With the name of its stack, which a row read alone does not have. */
  async named(instance: StackInstanceEntity): Promise<StackInstanceEntity> {
    const row = await this.rows.findOne({
      where: { id: instance.id },
      relations: { stack: true },
    });
    return row ?? instance;
  }

  async shown(rows: StackInstanceEntity[]): Promise<StackInstanceDto[]> {
    if (!rows.length) return [];
    const members = await this.applications.find({
      where: {
        stackInstanceId: In(rows.map((i) => i.id)),
        deletedAt: IsNull(),
      },
      select: { id: true, status: true, stackInstanceId: true },
    });
    const real = await this.realDataOf(rows);
    const last = await this.lastBackupsOf(rows);
    const published = await this.routes.published(rows.map((i) => i.id));
    const leaving = await leavingEarlier(this.rows.manager, rows);
    const settings = new Map<string, SettingsNow>();
    for (const row of rows) settings.set(row.id, await this.settingsNow(row));
    const limits = new Map<string, InstanceLimits>();
    const keyOf = ({ projectId, origin }: StackInstanceEntity) =>
      `${projectId} ${isOfFork(origin)}`;
    for (const row of rows) {
      if (!row.projectId || limits.has(keyOf(row))) continue;
      limits.set(
        keyOf(row),
        await this.admission.limitsOf(
          this.rows.manager,
          row.projectId,
          isOfFork(row.origin),
        ),
      );
    }
    return rows.map((instance) => {
      const { createdAt, state, projectId, origin, asleep } = instance;
      const own = isWanted(state) ? limits.get(keyOf(instance)) : undefined;
      const life = own && own.maxHours * HOUR;
      return {
        id: instance.id,
        name: instanceTitle(instance),
        code: instance.code,
        stackId: instance.stackId,
        projectId,
        clusterId: instance.clusterId,
        state,
        asleep:
          asleep && isWanted(state)
            ? { since: asleep.since, by: asleep.by, stopped: !!asleep.down }
            : null,
        fallsAsleepAt: fallsAsleepAt(instance, own?.sleepAfterHours ?? null),
        waitingForRoom: waitsForRoom(
          instance,
          members.filter((m) => m.stackInstanceId === instance.id),
        ),
        lastError: instance.lastError,
        addresses: this.addressesOf(instance, published),
        origin: {
          via: origin.via,
          pullRequest: origin.pullRequest
            ? { ...origin.pullRequest, fork: !!origin.pullRequest.fork }
            : null,
        },
        originKey:
          instance.originKey === instance.code ? null : instance.originKey,
        requestedBy: instance.requestedBy,
        versions: instance.versions.map(
          ({ component, from, ref, commit, image }) => ({
            component,
            from,
            ref,
            commit: commit ?? null,
            digest: image?.digest ?? null,
          }),
        ),
        ...settings.get(instance.id),
        createdAt,
        expiresAt: instance.expiresAt,
        goesAwayAt: leaving.get(instance.id) ?? instance.expiresAt,
        realData: real.get(instance.id) ?? null,
        latestExpiry: life ? new Date(createdAt.getTime() + life) : null,
        removalAskedAt: instance.cleaningSince,
        removedAt: instance.removedAt,
        remains: instance.remains.map((r) => ({
          kind: r.kind,
          name: r.name,
          where: r.where ?? null,
          reason: r.reason ?? null,
          leftToYou: !!r.notOurs || !!r.outside,
        })),
        lastBackup: last.get(instance.id) ?? null,
      };
    });
  }

  async settingsNow(instance: StackInstanceEntity): Promise<SettingsNow> {
    const { id, realData, origin } = instance;
    const neverCame =
      !!realData && realDataNeverCame(realData, await this.data.dataOf(id));
    return {
      network: networkDto(networkNow(instance, neverCame), {
        withOriginal: (!!realData && !neverCame) || !!origin?.pullRequest?.fork,
      }),
      signIn: !opensToAnybody(instance),
      usedByAnybody: usedByAnybody(instance),
    };
  }

  private async lastBackupsOf(
    rows: StackInstanceEntity[],
  ): Promise<Map<string, LastBackupView>> {
    const found = new Map<string, LastBackupView>();
    for (const row of rows) {
      if (!isWantedBackup(row.dataWanted?.lastBackup) && !row.asleep) continue;
      const data = isWanted(row.state) ? null : await this.data.dataOf(row.id);
      const view = lastBackupView(row, data);
      if (view) found.set(row.id, view);
    }
    return found;
  }

  private async realDataOf(
    rows: StackInstanceEntity[],
  ): Promise<Map<string, StackInstanceDto['realData']>> {
    const found = new Map<string, StackInstanceDto['realData']>();
    for (const { id, realData, state } of rows) {
      if (!realData) continue;
      const removed = state === StackInstanceState.REMOVED;
      const data = removed ? null : await this.data.dataOf(id);
      const members = await this.applications.find({
        where: { stackInstanceId: id },
        select: { id: true, componentName: true },
      });
      const nameOf = (of: string) =>
        members.find((a) => a.id === of)?.componentName ?? 'database';
      const view = realDataView(realData, data, nameOf);
      found.set(id, removed ? { ...view, state: 'gone', saved: false } : view);
    }
    return found;
  }

  /** Null while they are not given yet, or nothing answers at them. */
  private addressesOf(
    { id, addresses, state }: StackInstanceEntity,
    published: Map<string, StackInstanceDto['addresses']>,
  ): StackInstanceDto['addresses'] {
    const found = published.get(id) ?? [];
    const expected = !addresses || Object.keys(addresses).length > 0;
    return !found.length && expected && isWanted(state) ? null : found;
  }
}
