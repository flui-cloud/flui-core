import {
  HttpException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ActionSubjectNames } from '../action-subject-names';
import { CommandArguments, CommandTarget, isUuid } from './command.core';

interface Kind {
  type: string;
  /** Which argument names it, tried in order. */
  id: readonly string[];
  sql: string;
}

/** Columns every query below answers with; `v_…` ones are what must not change while a person decides. */
interface Row {
  id: string;
  name?: string | null;
  clusterId?: string | null;
  clusterName?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  [version: `v_${string}`]: string | number | boolean | null | undefined;
}

const APPLICATION = `
  SELECT a.id, a.name, a."clusterId", c.name AS "clusterName",
         a."projectId", p.name AS "projectName",
         r."revisionNumber" AS "v_release", a."imageRef" AS "v_image"
    FROM applications a
    LEFT JOIN infrastructure_clusters c ON c.id = a."clusterId"
    LEFT JOIN projects p ON p.id = a."projectId"
    LEFT JOIN app_revisions r ON r.id = a."currentRevisionId"
   WHERE a.id = $1`;

const CLUSTER = `
  SELECT c.id, c.name, c.id AS "clusterId", c.name AS "clusterName"
    FROM infrastructure_clusters c WHERE c.id = $1`;

const migration = (table: string, app: string): string => `
  SELECT m.id, a.name, m."targetClusterId" AS "clusterId",
         c.name AS "clusterName", a."projectId", p.name AS "projectName"
    FROM ${table} m
    LEFT JOIN applications a ON a.id = m."${app}"
    LEFT JOIN infrastructure_clusters c ON c.id = m."targetClusterId"
    LEFT JOIN projects p ON p.id = a."projectId"
   WHERE m.id = $1`;

/** First match wins, so a route about a part of something comes before the thing itself. */
const KINDS: readonly [RegExp, Kind][] = [
  [
    /\/clusters\/:(id|clusterId)\/(nodes|workers)\/:nodeId/,
    {
      type: 'server',
      id: ['nodeId'],
      sql: `SELECT n.id, n."serverName" AS name, n."clusterId", c.name AS "clusterName"
              FROM infrastructure_cluster_nodes n
              LEFT JOIN infrastructure_clusters c ON c.id = n."clusterId"
             WHERE n.id = $1`,
    },
  ],
  [
    /^\w+ \/applications\/:(id|appId)(\/|$)/,
    { type: 'application', id: ['id', 'appId'], sql: APPLICATION },
  ],
  [
    /\/stack-instances\/:instanceId(\/|$)/,
    {
      type: 'temporary instance',
      id: ['instanceId'],
      sql: `SELECT i.id, COALESCE(s.name || ' (' || i.code || ')', i.code) AS name,
                   i."clusterId", c.name AS "clusterName", i."projectId", p.name AS "projectName"
              FROM stack_instances i
              LEFT JOIN stacks s ON s.id = i."stackId"
              LEFT JOIN infrastructure_clusters c ON c.id = i."clusterId"
              LEFT JOIN projects p ON p.id = i."projectId"
             WHERE i.id = $1`,
    },
  ],
  [
    /\/stacks\/:stackId(\/|$)/,
    {
      type: 'stack',
      id: ['stackId'],
      sql: `SELECT s.id, s.name, s."clusterId", c.name AS "clusterName",
                   s."projectId", p.name AS "projectName"
              FROM stacks s
              LEFT JOIN infrastructure_clusters c ON c.id = s."clusterId"
              LEFT JOIN projects p ON p.id = s."projectId"
             WHERE s.id = $1`,
    },
  ],
  [
    /^\w+ \/projects\/:(id|projectId)(\/|$)/,
    {
      type: 'project',
      id: ['projectId', 'id'],
      sql: `SELECT p.id, p.name, p.id AS "projectId", p.name AS "projectName"
              FROM projects p WHERE p.id = $1`,
    },
  ],
  [
    /^\w+ \/app-migrations\/:id/,
    {
      type: 'migration',
      id: ['id'],
      sql: migration('app_migrations', 'srcAppId'),
    },
  ],
  [
    /^\w+ \/db-migrations\/:id/,
    {
      type: 'migration',
      id: ['id'],
      sql: migration('db_migrations', 'srcAppId'),
    },
  ],
  [
    /^\w+ \/full-migrations\/:id/,
    {
      type: 'migration',
      id: ['id'],
      sql: migration('full_migrations', 'appId'),
    },
  ],
  [
    /^\w+ \/catalog\/installs\/:id/,
    {
      type: 'installed app',
      id: ['id'],
      sql: `SELECT i.id, i."displayName" AS name, i."clusterId",
                   c.name AS "clusterName", i."projectId", p.name AS "projectName"
              FROM catalog_installs i
              LEFT JOIN infrastructure_clusters c ON c.id = i."clusterId"
              LEFT JOIN projects p ON p.id = i."projectId"
             WHERE i.id = $1`,
    },
  ],
  [
    /^\w+ \/infrastructure\/scaling-groups\/:id/,
    {
      type: 'scaling group',
      id: ['id'],
      sql: `SELECT g.id, g.name, g."clusterId", c.name AS "clusterName",
                   g."minNodes" AS "v_least servers", g."maxNodes" AS "v_most servers"
              FROM infrastructure_scaling_groups g
              LEFT JOIN infrastructure_clusters c ON c.id = g."clusterId"
             WHERE g.id = $1`,
    },
  ],
  [
    /^\w+ \/auth\/api-keys\/:id/,
    {
      type: 'key',
      id: ['id'],
      sql: `SELECT k.id, k.name, k.scopes AS "v_scopes",
                   k."applicationIds" AS "v_applications", k."projectIds" AS "v_projects",
                   k."temporaryInstancesOnly" AS "v_temporary instances only"
              FROM api_keys k WHERE k.id = $1 AND k.revoked = false`,
    },
  ],
  [
    /^\w+ \/iam\/grants\/:id/,
    {
      type: 'access',
      id: ['id'],
      sql: `SELECT b.id, b."principalRef" AS name, b.role AS "v_role"
              FROM iam_role_bindings b WHERE b.id = $1`,
    },
  ],
  [
    /^\w+ \/iam\/access-requests\/:id/,
    {
      type: 'access request',
      id: ['id'],
      sql: `SELECT q.id, q."requesterEmail" AS name, q."scopeLabel" AS "v_scope",
                   q."durationMinutes" AS "v_minutes", q.status AS "v_status"
              FROM access_requests q WHERE q.id = $1`,
    },
  ],
  [
    /^\w+ \/backup-policies\/:id/,
    {
      type: 'backup policy',
      id: ['id'],
      sql: `SELECT b.id, b.name, b."clusterId", c.name AS "clusterName"
              FROM backup_policies b
              LEFT JOIN infrastructure_clusters c ON c.id = b."clusterId"
             WHERE b.id = $1`,
    },
  ],
  [
    /^\w+ \/observability\/alert-destinations\/:id/,
    {
      type: 'alert destination',
      id: ['id'],
      sql: `SELECT d.id, d.kind AS name FROM alert_destinations d WHERE d.id = $1`,
    },
  ],
  [
    /^\w+ \/operating-context\/:id/,
    {
      type: 'note',
      id: ['id'],
      sql: `SELECT o.id, o.title AS name FROM operating_context_entries o WHERE o.id = $1`,
    },
  ],
  [
    /^\w+ \/repositories\/:id/,
    {
      type: 'repository',
      id: ['id'],
      sql: `SELECT r.id, r.repository_full_name AS name FROM repositories r WHERE r.id = $1`,
    },
  ],
  [
    /\/clusters?\/:(id|clusterId)(\/|$)/,
    { type: 'cluster', id: ['clusterId', 'id'], sql: CLUSTER },
  ],
];

export function kindOf(action: string): Kind | undefined {
  return KINDS.find(([route]) => route.test(action))?.[1];
}

/** Every statement above, so a test can run them all against the real schema. */
export function targetStatements(): string[] {
  return KINDS.map(([, kind]) => kind.sql);
}

const NOT_READ =
  'Flui could not read what this would act on. Nobody was asked. Try again.';

const ROLLBACK = 'POST /applications/:id/rollback';

/** Reads what a request is about: its stable id, where it runs, and the state the person is agreeing to. */
@Injectable()
export class CommandTargetService {
  private readonly logger = new Logger(CommandTargetService.name);

  constructor(
    private readonly db: DataSource,
    @Optional() private readonly names?: ActionSubjectNames,
  ) {}

  async read(
    action: string,
    args: CommandArguments,
  ): Promise<CommandTarget | null> {
    const taken = await this.names?.covered(action, args.params, args.body);
    const target = await this.about(action, args);
    if (!taken?.length) return target;
    if (!target) throw new ServiceUnavailableException(NOT_READ);
    return { ...target, taken };
  }

  private async about(
    action: string,
    args: CommandArguments,
  ): Promise<CommandTarget | null> {
    const kind = kindOf(action);
    if (!kind) return this.whereItGoes(args);
    const id = kind.id.map((name) => args.params[name]).find(Boolean);
    if (!id || !isUuid(id)) return null;
    const rows: Row[] = await this.db.query(kind.sql, [id]);
    const row = rows[0];
    if (!row) return null;
    const target = toTarget(kind.type, row);
    if (action === ROLLBACK) {
      target.version = {
        ...target.version,
        ...(await this.releaseAskedFor(id, args.body)),
      };
    }
    return target;
  }

  /**
   * The same, where not being able to read it must not stop a request from
   * being raised, unless what is there decides what a yes to it covers.
   */
  async describe(
    action: string,
    args: CommandArguments,
  ): Promise<CommandTarget | null> {
    try {
      return await this.read(action, args);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (this.names?.dependsOnWhatIsThere(action)) {
        this.logger.error(`${action} not read: ${String(error)}`);
        throw new ServiceUnavailableException(NOT_READ);
      }
      this.logger.warn(
        `Could not read what ${action} is about: ${String(error)}`,
      );
      return null;
    }
  }

  private async releaseAskedFor(
    applicationId: string,
    body: unknown,
  ): Promise<Record<string, string | null>> {
    const asked = (body ?? {}) as {
      revisionNumber?: unknown;
      buildId?: unknown;
    };
    const byNumber = Number(asked.revisionNumber) || null;
    const byBuild = isUuid(asked.buildId) ? asked.buildId : null;
    if (!byNumber && !byBuild) return {};
    const rows: { imageRef?: string | null }[] = await this.db.query(
      `SELECT "imageRef" FROM app_revisions
        WHERE "applicationId" = $1
          AND ("revisionNumber" = $2 OR ($2::int IS NULL AND "buildId" = $3))
        LIMIT 1`,
      [applicationId, byNumber, byBuild],
    );
    return { 'image it goes back to': rows[0]?.imageRef ?? null };
  }

  /** Something that does not exist yet still has a cluster and a project it will live in. */
  private async whereItGoes(
    args: CommandArguments,
  ): Promise<CommandTarget | null> {
    const body = (args.body ?? {}) as Record<string, unknown>;
    const clusterId = [args.params.clusterId, body.clusterId].find(isUuid);
    const projectId = isUuid(body.projectId) ? body.projectId : undefined;
    if (!clusterId && !projectId) return null;
    const [cluster] = clusterId
      ? await this.db.query(CLUSTER, [clusterId])
      : [undefined];
    const [project] = projectId
      ? await this.db.query(`SELECT id, name FROM projects WHERE id = $1`, [
          projectId,
        ])
      : [undefined];
    return toTarget('installation', {
      id: (clusterId ?? projectId) as string,
      clusterId,
      clusterName: cluster?.name,
      projectId,
      projectName: project?.name,
    });
  }
}

function toTarget(type: string, row: Row): CommandTarget {
  const version: NonNullable<CommandTarget['version']> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith('v_')) version[key.slice(2)] = value ?? null;
  }
  return {
    type,
    id: row.id,
    ...(row.name?.trim() ? { name: row.name.trim() } : {}),
    ...(row.clusterId ? { clusterId: row.clusterId } : {}),
    ...(row.clusterName ? { clusterName: row.clusterName } : {}),
    ...(row.projectId ? { projectId: row.projectId } : {}),
    ...(row.projectName ? { projectName: row.projectName } : {}),
    ...(Object.keys(version).length ? { version } : {}),
  };
}
