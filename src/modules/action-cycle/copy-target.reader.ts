import type { DataSource } from 'typeorm';
import {
  type DescribedApp,
  datastoreOf,
} from '../data-capabilities/data-capabilities.core';
import { DATASTORES } from '../data-capabilities/datastore-descriptors';
import type { StackInstanceEntity } from '../stacks/entities/stack-instance.entity';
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
export const STOPS_FORKS =
  'DELETE /projects/:projectId/stacks/:stackId/previews/forks';
export const SETS_DEFAULTS =
  'PUT /projects/:projectId/stacks/:stackId/instance-defaults';
const REPLACES_DATA =
  'POST /projects/:projectId/stack-instances/:instanceId/recreate-from-production';

export const COPIES_DATA: ReadonlySet<string> = new Set([
  COPIES_DATA_AGAIN,
  REPLACES_DATA,
  'POST /projects/:projectId/stacks/:stackId/clone/from-production',
  'POST /projects/:projectId/stacks/:stackId/instances/from-production',
]);

/** The only ones that may say another project: elsewhere it is no word of theirs, and is not listened to. */
export const CLONES: ReadonlySet<string> = new Set([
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
  /** Pull requests of other repositories go to a cluster of their own. */
  forks?: boolean;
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
  const to =
    action === ASKS_PREVIEW
      ? await placeOfPreview(db, row, body)
      : (idIn(asked.clusterId) ?? row.to);
  if (!to) return null;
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
  const to =
    action === ASKS_PREVIEW
      ? `COALESCE(previews->>'clusterId', "clusterId"::text)`
      : '"clusterId"';
  return `SELECT id AS "stackId", "clusterId" AS "from", ${to} AS "to", "projectId", "projectId" AS "fromProject", "forkPreviews" IS NOT NULL AS forks FROM "stacks" WHERE id = $1`;
}

export type LivePreview = Pick<
  StackInstanceEntity,
  | 'id'
  | 'clusterId'
  | 'origin'
  | 'realData'
  | 'settings'
  | 'versions'
  | 'expiresAt'
  | 'state'
  | 'asleep'
  | 'dataWanted'
  | 'generation'
>;

/** The instances pull requests of a stack have now: all of them, or those of one number, in whichever repository. */
export const livePreviews = (
  db: Reads,
  stackId: string,
  number: number | '%' = '%',
): Promise<LivePreview[]> =>
  db.query(
    `SELECT id, "clusterId", origin, "realData", settings, versions, "expiresAt", state, asleep, "dataWanted", generation FROM "stack_instances" WHERE "stackId" = $1 AND "originKey" LIKE $2 AND "cleaningSince" IS NULL`,
    [stackId, previewKey('%', number)],
  );

/** What a request for the preview of a pull request finds there. `isTheOne`: it is about that one, and makes none. */
export async function previewsAsked(
  db: Reads,
  stackId: string,
  body: unknown,
): Promise<{ live: LivePreview[]; isTheOne: boolean }> {
  const { number, repository } = (body ?? {}) as Record<string, unknown>;
  const live = await livePreviews(db, stackId, Number(number));
  const its = live[0]?.origin?.pullRequest?.repository;
  const isTheOne =
    live.length === 1 &&
    (!repository || String(repository).toLowerCase() === its?.toLowerCase());
  return { live, isTheOne };
}

/** Null when more than one is possible: whether it comes from another repository, only GitHub knows. */
export async function placeOfPreview(
  db: Reads,
  { stackId, to, forks }: Pick<PlaceRow, 'stackId' | 'to' | 'forks'>,
  body: unknown,
): Promise<string | null> {
  const { live, isTheOne } = await previewsAsked(db, stackId, body);
  const may = new Set<string | null>(live.map((i) => i.clusterId));
  if (!isTheOne) may.add(forks ? null : to);
  return may.size === 1 ? [...may][0] : null;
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

/** The parts of this stack whose files Flui does not recognise. */
export async function unrecognisedIn(
  db: DataSource,
  stackId: string | null | undefined,
): Promise<Set<string>> {
  if (!stackId) return new Set();
  const rows: (DescribedApp & { component: string })[] = await db.query(
    `SELECT COALESCE("componentName", name) AS component, labels, "imageRef", volumes FROM "applications" WHERE "stackId" = $1 AND "stackInstanceId" IS NULL AND "deletedAt" IS NULL`,
    [stackId],
  );
  return new Set(
    rows
      .filter((app) => datastoreOf(app)?.key === DATASTORES.unrecognised.key)
      .map((app) => app.component),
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
  return (await livePreviews(db, stackId, Number(number))).map((i) => i.id);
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
