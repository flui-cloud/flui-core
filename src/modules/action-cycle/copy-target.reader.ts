import type { DataSource } from 'typeorm';
import { previewKey } from '../stacks/previews/stack-previews.core';
import type { ActionBinding } from './action-cycle.core';
import type { CopyTarget } from './copy-target.core';

export const RETRIES_INSTANCE =
  'POST /projects/:projectId/stack-instances/:instanceId/retry';
export const UPDATES_INSTANCE =
  'PATCH /projects/:projectId/stack-instances/:instanceId';
export const ASKS_PREVIEW =
  'POST /projects/:projectId/stacks/:stackId/previews/pull-requests';
export const COPIES_DATA_AGAIN =
  'POST /projects/:projectId/stacks/:stackId/cloning/retry-from-production';
export const MAKES_INSTANCE =
  'POST /projects/:projectId/stacks/:stackId/instances';
export const SETS_PREVIEWS =
  'PUT /projects/:projectId/stacks/:stackId/previews';
const REPLACES_DATA =
  'POST /projects/:projectId/stack-instances/:instanceId/recreate-from-production';

export const COPIES_DATA: ReadonlySet<string> = new Set([
  COPIES_DATA_AGAIN,
  REPLACES_DATA,
  'POST /projects/:projectId/stacks/:stackId/clone/from-production',
  'POST /projects/:projectId/stacks/:stackId/instances/from-production',
]);

/** The only ones that may say another project: elsewhere it is no word of theirs, and is not listened to. */
const CLONES: ReadonlySet<string> = new Set([
  'POST /projects/:projectId/stacks/:stackId/clone',
  'POST /projects/:projectId/stacks/:stackId/clone/from-production',
]);

/** Those that name where they go, with data or without. */
export const COPIES: ReadonlySet<string> = new Set([
  ...COPIES_DATA,
  ...CLONES,
  MAKES_INSTANCE,
  ASKS_PREVIEW,
  SETS_PREVIEWS,
]);

/** Where it goes is settled already: a cluster in the body is no word of theirs. */
const SETTLED: ReadonlySet<string> = new Set([
  REPLACES_DATA,
  COPIES_DATA_AGAIN,
  ASKS_PREVIEW,
]);

const isOn = (value: unknown): boolean => value != null && value !== false;

/** Whether settings of previews have Flui make instances by itself. */
export const makesThem = (body: unknown): boolean => {
  const { create, recreate } = (body ?? {}) as Record<string, unknown>;
  return isOn(create) || isOn(recreate);
};

export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a request to copy is about: the stack it is read from, and where it goes. */
export interface CopyRead {
  /** Null when the original is gone. */
  stackId: string | null;
  target: CopyTarget;
}

interface PlaceRow {
  stackId: string | null;
  from: string | null;
  to: string;
  projectId: string;
  fromProject: string | null;
}

const idIn = (value: unknown): string | undefined =>
  typeof value === 'string' && UUID.test(value)
    ? value.toLowerCase()
    : undefined;

/** Null for what copies nothing, or a stack nobody knows. Throws when it cannot be read. */
export async function readCopy(
  db: DataSource,
  action: string,
  binding: ActionBinding | undefined,
  body: unknown,
): Promise<CopyRead | null> {
  if (!COPIES.has(action)) return null;
  if (action === SETS_PREVIEWS && !makesThem(body)) return null;
  const id = binding?.[action === REPLACES_DATA ? 'instanceId' : 'stackId'];
  if (!idIn(id)) return null;
  const [row]: PlaceRow[] = await db.query(placeOf(action), [id]);
  if (!row) return null;
  const asked = (SETTLED.has(action) ? {} : (body ?? {})) as Record<
    string,
    unknown
  >;
  const to = idIn(asked.clusterId) ?? row.to;
  const projectId =
    (CLONES.has(action) && idIn(asked.projectId)) || row.projectId;
  const named: { id: string; name: string }[] = await db.query(
    `SELECT id, name FROM "infrastructure_clusters" WHERE id = $1 UNION ALL SELECT id, name FROM "projects" WHERE id = $2`,
    [to, projectId],
  );
  const nameOf = (wanted: string) =>
    named.find((n) => n.id === wanted)?.name?.trim() || wanted;
  return {
    stackId: row.stackId,
    target: {
      cluster: nameOf(to),
      project: nameOf(projectId),
      isAway: row.from ? row.from !== to : null,
      isOtherProject: row.from ? row.fromProject !== projectId : null,
      ...(action === SETS_PREVIEWS ? { isMany: true } : {}),
    },
  };
}

function placeOf(action: string): string {
  if (action === REPLACES_DATA) {
    return `SELECT s.id AS "stackId", s."clusterId" AS "from", i."clusterId" AS "to", i."projectId", s."projectId" AS "fromProject" FROM "stack_instances" i LEFT JOIN "stacks" s ON s.id = i."stackId" WHERE i.id = $1`;
  }
  if (action === COPIES_DATA_AGAIN) {
    return `SELECT o.id AS "stackId", o."clusterId" AS "from", s."clusterId" AS "to", s."projectId", o."projectId" AS "fromProject" FROM "stacks" s LEFT JOIN "stacks" o ON o.id::text = s.cloning->'from'->>'stackId' WHERE s.id = $1`;
  }
  // With pull requests of other repositories allowed, only GitHub knows which of the two clusters it is.
  const [to, only] =
    action === ASKS_PREVIEW
      ? [
          `COALESCE(previews->>'clusterId', "clusterId"::text)`,
          ' AND "forkPreviews" IS NULL',
        ]
      : ['"clusterId"', ''];
  return `SELECT id AS "stackId", "clusterId" AS "from", ${to} AS "to", "projectId", "projectId" AS "fromProject" FROM "stacks" WHERE id = $1${only}`;
}

/** When each of these backups was taken, by its id and the component it is of. Only those of this stack. */
export async function backupsTaken(
  db: DataSource,
  ids: string[],
  stackId: string | null | undefined,
): Promise<Map<string, string>> {
  if (!ids.length || !stackId) return new Map();
  const rows: { id: string; component: string; takenAt: Date }[] =
    await db.query(
      `SELECT b.id, b."createdAt" AS "takenAt", COALESCE(a."componentName", a.name) AS component FROM "backup_artifacts" b JOIN "applications" a ON a.id::text = b."manifestSummary"->>'applicationId' WHERE b.id = ANY($1::uuid[]) AND b."engineClass" = 'database' AND a."stackId" = $2 AND a."stackInstanceId" IS NULL`,
      [ids, stackId],
    );
  return new Map(
    rows.map((r) => [
      `${r.id} ${r.component}`,
      new Date(r.takenAt).toISOString(),
    ]),
  );
}

export interface NewBackup {
  component: string;
  artifactId: string;
  takenAt: string;
  /** The database it is of. */
  applicationId: string | null;
}

type Reads = Pick<DataSource, 'query'>;

interface AskedRow {
  asked: { at: string; generation: number } | null;
  renewed: number | null;
  real: { generation: number; state: string } | null;
  fresh: {
    generation: number;
    of: Record<string, { jobId?: string }>;
  } | null;
}

/** The instances a request goes on preparing. None when it only moves the end of one. */
export async function goesOnWith(
  db: Reads,
  action: string,
  binding: ActionBinding | undefined,
  body: unknown,
): Promise<string[]> {
  const { instanceId, stackId } = binding ?? {};
  const { versions, number } = (body ?? {}) as Record<string, unknown>;
  if (action === RETRIES_INSTANCE || (action === UPDATES_INSTANCE && versions))
    return idIn(instanceId) ? [instanceId] : [];
  if (action !== ASKS_PREVIEW || !idIn(stackId)) return [];
  const rows: { id: string }[] = await db.query(
    `SELECT id FROM "stack_instances" WHERE "stackId" = $1 AND "originKey" LIKE $2 AND "cleaningSince" IS NULL`,
    [stackId, previewKey('%', Number(number))],
  );
  return rows.map((r) => r.id);
}

/**
 * The new backups that were taken for an instance after its data was asked for,
 * and that going on with it would load: whoever says yes to that is told of when.
 */
export async function newBackupsWaiting(
  db: Reads,
  instanceId: string | undefined,
): Promise<NewBackup[]> {
  if (!idIn(instanceId)) return [];
  const [row]: AskedRow[] = await db.query(
    `SELECT "realData" AS asked, data->'renewed' AS renewed, data->'real' AS real, data->'fresh' AS fresh FROM "stack_instances" WHERE id = $1`,
    [instanceId],
  );
  const { asked, renewed, real, fresh } = row ?? {};
  if (!asked) return [];
  if (fresh?.generation !== asked.generation) return [];
  const isStillToCome =
    (renewed ?? 0) < asked.generation ||
    (real?.generation === asked.generation &&
      !['ready', 'clearing', 'cleared'].includes(real.state));
  const jobs = Object.entries(fresh.of ?? {}).filter(([, f]) => f.jobId);
  if (!isStillToCome || !jobs.length) return [];
  const rows: {
    jobId: string;
    id: string;
    takenAt: Date;
    applicationId: string | null;
  }[] = await db.query(
    `SELECT j.id AS "jobId", b.id, b."createdAt" AS "takenAt", b."manifestSummary"->>'applicationId' AS "applicationId" FROM "backup_jobs" j JOIN "backup_artifacts" b ON b."backupJobId" = j.id WHERE j.id = ANY($1::uuid[]) AND j.status IN ('completed', 'partially_completed') AND j."startedAt" >= $2::timestamptz`,
    [jobs.map(([, f]) => f.jobId), asked.at],
  );
  return jobs.flatMap(([component, { jobId }]) =>
    rows
      .filter((r) => r.jobId === jobId)
      .map((r) => ({
        component,
        artifactId: r.id,
        takenAt: new Date(r.takenAt).toISOString(),
        applicationId: r.applicationId ?? null,
      })),
  );
}
