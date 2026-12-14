import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { DbMigrationEntity } from '../../db-lifecycle/entities/db-migration.entity';
import { AppMigrationEntity } from '../../app-migration/entities/app-migration.entity';

/**
 * While a move builds a copy, the copy runs and serves nobody: a database kept
 * in step before its promotion, an application started on the destination
 * before the cutover. From creation until the copy takes over, its alerts are
 * the move's business, which reports its own failure.
 */
export interface MoveWindow {
  appId: string;
  /** Set for an application leg: the copy runs under the same application, on another cluster. */
  clusterId?: string;
  from: Date;
  until: Date | null;
}

export interface AlertSubjectAt {
  applicationId?: string | null;
  clusterId?: string | null;
  startsAt: Date;
}

export function databaseMoveWindows(rows: DbMigrationEntity[]): MoveWindow[] {
  return rows
    .filter((m) => m.dstAppId)
    .map((m) => ({
      appId: m.dstAppId as string,
      from: m.createdAt,
      until: m.promoteConfirmedAt ?? m.finishedAt ?? null,
    }));
}

export function applicationMoveWindows(
  rows: AppMigrationEntity[],
): MoveWindow[] {
  return rows.map((m) => {
    const activated = m.bridgeState?.activatedAt;
    return {
      appId: m.srcAppId,
      clusterId: m.targetClusterId,
      from: m.createdAt,
      until:
        (activated ? new Date(activated) : null) ??
        m.dnsFlippedAt ??
        m.finishedAt ??
        null,
    };
  });
}

/**
 * Judged on when the alert started, so its recovery is held exactly when its
 * firing was: a copy promoted in between must not announce "recovered" for
 * something nobody was told about.
 */
export function heldForMove(
  alert: AlertSubjectAt,
  windows: MoveWindow[],
): boolean {
  if (!alert.applicationId) return false;
  const at = alert.startsAt.getTime();
  return windows.some(
    (w) =>
      w.appId === alert.applicationId &&
      (w.clusterId === undefined || w.clusterId === alert.clusterId) &&
      at >= w.from.getTime() &&
      (w.until === null || at < w.until.getTime()),
  );
}

@Injectable()
export class MovingCopiesService {
  constructor(
    @InjectRepository(DbMigrationEntity)
    private readonly dbMigrations: Repository<DbMigrationEntity>,
    @InjectRepository(AppMigrationEntity)
    private readonly appMigrations: Repository<AppMigrationEntity>,
  ) {}

  async windowsFor(appIds: string[]): Promise<MoveWindow[]> {
    const ids = [...new Set(appIds)];
    if (ids.length === 0) return [];
    const [databases, applications] = await Promise.all([
      this.dbMigrations.find({ where: { dstAppId: In(ids) } }),
      this.appMigrations.find({ where: { srcAppId: In(ids) } }),
    ]);
    return [
      ...databaseMoveWindows(databases),
      ...applicationMoveWindows(applications),
    ];
  }
}
