import { Injectable } from '@nestjs/common';
import { EntityManager, In } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { AppMigrationStatus } from '../../app-migration/enums/app-migration.enum';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { BackupClusterProtectionEntity } from '../entities/backup-cluster-protection.entity';
import { BackupJobEntity } from '../entities/backup-job.entity';
import { BackupPolicyDestinationEntity } from '../entities/backup-policy-destination.entity';
import { BackupPolicyEntity } from '../entities/backup-policy.entity';
import { RestoreJobEntity } from '../entities/restore-job.entity';
import {
  BackupEngineClass,
  isRetiredEngineClass,
} from '../enums/backup-engine-class.enum';
import { BackupJobStatus } from '../enums/backup-job.enum';
import { DestinationRole } from '../enums/destination-role.enum';
import { RestoreJobStatus } from '../enums/restore-job.enum';
import { deletedSourceOf } from '../utils/deleted-application-backups.util';
import { DestinationUse } from '../utils/destination-forget.util';
import { policyClusterVerdict } from '../utils/policy-cluster.util';
import { ContinuousBackupEngineRegistry } from './continuous-backup-engine.registry';

const RUNNING_BACKUP = [
  BackupJobStatus.PENDING,
  BackupJobStatus.RUNNING,
  BackupJobStatus.UPLOADING,
  BackupJobStatus.REPLICATING,
];
const RUNNING_RESTORE = [
  RestoreJobStatus.PENDING,
  RestoreJobStatus.PREVIEWING,
  RestoreJobStatus.RESTORING,
];
const MOVING = [
  AppMigrationStatus.PENDING,
  AppMigrationStatus.PROVISIONING,
  AppMigrationStatus.READY,
  AppMigrationStatus.CUTOVER,
];
interface Linked {
  policies: BackupPolicyEntity[];
  /** Policies that would have nowhere to write without this destination. */
  onlyHere: Set<string>;
}

/**
 * Everything that still writes to a destination or reads from it. What belongs
 * to a cluster or an application that is gone is not a use.
 */
@Injectable()
export class DestinationUsesService {
  constructor(private readonly engines: ContinuousBackupEngineRegistry) {}

  async of(
    db: EntityManager,
    id: string,
  ): Promise<{
    usedBy: DestinationUse[];
    /** Policies that run no more and have no other place to write. */
    leaving: BackupPolicyEntity[];
  }> {
    const linked = await this.linkedPolicies(db, id);
    const clusters = await this.clusters(db);
    const used = await this.policiesInUse(db, linked.policies, clusters);
    const inUse = new Set(used.map((u) => u.id));
    return {
      usedBy: [
        ...used,
        ...(await this.protectionsInUse(db, id, clusters)),
        ...(await this.workspacesInUse(db, id)),
        ...(await this.runningBackups(db, id, linked.policies, clusters)),
        ...(await this.runningRestores(db, id, clusters)),
        ...(await this.movingApplications(db, id)),
      ],
      leaving: linked.policies.filter(
        (p) => !inUse.has(p.id) && linked.onlyHere.has(p.id),
      ),
    };
  }

  private async linkedPolicies(db: EntityManager, id: string): Promise<Linked> {
    const links = await db.find(BackupPolicyDestinationEntity, {
      where: { destinationId: id },
    });
    if (!links.length) return { policies: [], onlyHere: new Set() };
    const policies = await db.find(BackupPolicyEntity, {
      where: { id: In(links.map((l) => l.policyId)) },
      order: { createdAt: 'ASC' },
    });
    const primary = new Set(
      links
        .filter((l) => l.role === DestinationRole.PRIMARY)
        .map((l) => l.policyId),
    );
    return {
      policies,
      onlyHere: new Set(
        policies
          .filter(
            (p) =>
              primary.has(p.id) ||
              !p.destinations?.some((d) => d.destinationId !== id),
          )
          .map((p) => p.id),
      ),
    };
  }

  private async clusters(
    db: EntityManager,
  ): Promise<Map<string, ClusterEntity>> {
    const rows = await db.find(ClusterEntity, {
      select: { id: true, name: true, status: true, deletedAt: true },
      withDeleted: true,
    });
    return new Map(rows.map((c) => [c.id, c]));
  }

  /**
   * A schedule counts while it can still write here: one whose cluster or
   * application is gone never will, and a paused one does only if its database
   * goes on sending its changes, which a pause does not stop.
   */
  private async policiesInUse(
    db: EntityManager,
    policies: BackupPolicyEntity[],
    clusters: Map<string, ClusterEntity>,
  ): Promise<DestinationUse[]> {
    const ids = policies.flatMap((p) => p.scopeSelector?.applicationIds ?? []);
    const apps = ids.length
      ? await db.find(ApplicationEntity, {
          where: { id: In(ids) },
          select: { id: true, name: true, status: true, deletedAt: true },
          loadEagerRelations: false,
          withDeleted: true,
        })
      : [];
    const byId = new Map(apps.map((a) => [a.id, a]));
    return policies
      .filter((policy) => {
        if (isRetiredEngineClass(policy.engineClass)) return false;
        if (policy.engineClass === BackupEngineClass.PLATFORM) {
          return policy.enabled;
        }
        const cluster = clusters.get(policy.clusterId) ?? null;
        if (policyClusterVerdict(cluster) === 'retire') return false;
        if (deletedSourceOf(policy, byId)) return false;
        return policy.enabled || this.sendsChanges(policy);
      })
      .map((policy) => ({
        kind: 'schedule' as const,
        id: policy.id,
        name: policy.name,
        cluster: clusters.get(policy.clusterId)?.name ?? null,
      }));
  }

  private sendsChanges(policy: BackupPolicyEntity): boolean {
    if (policy.engineClass !== BackupEngineClass.DATABASE) return false;
    if (!this.engines.supports(policy.engine)) return true;
    return this.engines.forEngine(policy.engine).pointInTime !== false;
  }

  private async protectionsInUse(
    db: EntityManager,
    id: string,
    clusters: Map<string, ClusterEntity>,
  ): Promise<DestinationUse[]> {
    const rows = await db.find(BackupClusterProtectionEntity, {
      where: [{ destinationId: id }, { replicaDestinationId: id }],
    });
    return rows.flatMap((row) => {
      const cluster = clusters.get(row.clusterId) ?? null;
      if (!cluster || policyClusterVerdict(cluster) === 'retire') return [];
      return [
        {
          kind: 'cluster-protection' as const,
          id: row.id,
          name: cluster.name,
          cluster: null,
        },
      ];
    });
  }

  private async workspacesInUse(
    db: EntityManager,
    id: string,
  ): Promise<DestinationUse[]> {
    const rows: Array<{ id: string; name: string }> = await db.query(
      `SELECT w."id", w."name" FROM "workspaces" w
         JOIN "infrastructure_clusters" c ON c."id" = w."clusterId"
        WHERE w."backupDestinationId" = $1 AND w."status" <> 'deleting'
          AND c."deletedAt" IS NULL AND c."status" <> 'deleted'
        ORDER BY w."createdAt"`,
      [id],
    );
    return rows.map((w) => ({ kind: 'workspace', ...w, cluster: null }));
  }

  private async runningBackups(
    db: EntityManager,
    id: string,
    policies: BackupPolicyEntity[],
    clusters: Map<string, ClusterEntity>,
  ): Promise<DestinationUse[]> {
    const byId = new Map(policies.map((p) => [p.id, p]));
    // A run without a schedule, as the last backup of a temporary instance, is
    // known to write here only by the backup it opened.
    const opened: Array<{ id: string; name: string | null }> = await db.query(
      `SELECT DISTINCT j."id", p."name" FROM "backup_artifact_locations" l
         JOIN "backup_artifacts" a ON a."id" = l."artifactId"
         JOIN "backup_jobs" j ON j."id" = a."backupJobId"
         LEFT JOIN "applications" p ON p."id" = j."applicationId"
        WHERE l."destinationId" = $1 AND j."status"::text = ANY($2)`,
      [id, RUNNING_BACKUP],
    );
    const nameOf = new Map(opened.map((o) => [o.id, o.name]));
    const status = In(RUNNING_BACKUP);
    const jobs =
      policies.length || opened.length
        ? await db.find(BackupJobEntity, {
            where: [
              { policyId: In([...byId.keys()]), status },
              { id: In([...nameOf.keys()]), status },
            ],
          })
        : [];
    const copies: Array<{ id: string; name: string | null }> = await db.query(
      `SELECT c."id", w."name" FROM "workspace_copies" c
         LEFT JOIN "workspaces" w ON w."id" = c."workspaceId"
        WHERE c."destinationId" = $1 AND c."status" = 'running'`,
      [id],
    );
    return [
      ...jobs.flatMap((job) => {
        const cluster = clusters.get(job.clusterId) ?? null;
        if (policyClusterVerdict(cluster) === 'retire') return [];
        return [
          {
            kind: 'backup-running' as const,
            id: job.id,
            name:
              byId.get(job.policyId ?? '')?.name ??
              nameOf.get(job.id) ??
              job.id,
            cluster: cluster?.name ?? null,
          },
        ];
      }),
      ...copies.map((c) => ({
        kind: 'backup-running' as const,
        id: c.id,
        name: c.name ?? 'a Workspace',
        cluster: null,
      })),
    ];
  }

  private async runningRestores(
    db: EntityManager,
    id: string,
    clusters: Map<string, ClusterEntity>,
  ): Promise<DestinationUse[]> {
    const jobs = await db.find(RestoreJobEntity, {
      where: { sourceDestinationId: id, status: In(RUNNING_RESTORE) },
    });
    return jobs.flatMap((job) => {
      const cluster = clusters.get(job.targetClusterId) ?? null;
      if (policyClusterVerdict(cluster) === 'retire') return [];
      return [
        {
          kind: 'restore-running' as const,
          id: job.id,
          name: job.id,
          cluster: cluster?.name ?? null,
        },
      ];
    });
  }

  private async movingApplications(
    db: EntityManager,
    id: string,
  ): Promise<DestinationUse[]> {
    const rows: Array<{ id: string; name: string | null }> = await db.query(
      `SELECT m."id", a."name" FROM "app_migrations" m
         JOIN "infrastructure_clusters" c ON c."id" = m."srcClusterId"
         LEFT JOIN "applications" a ON a."id" = m."srcAppId"
        WHERE m."provisionOverrides"->>'volumeDestinationId' = $1
          AND m."status"::text = ANY($2)
          AND c."deletedAt" IS NULL AND c."status" <> 'deleted'`,
      [id, MOVING],
    );
    return rows.map((m) => ({
      kind: 'application-moving',
      id: m.id,
      name: m.name ?? 'an application',
      cluster: null,
    }));
  }
}
