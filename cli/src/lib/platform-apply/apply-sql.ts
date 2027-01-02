import {
  RECORDED_STEPS,
  RebuildOperationState,
  rebuildOperationSteps,
  reportStep,
} from 'src/modules/backups/utils/platform-rebuild.util';
import { SecureKeyFile } from '../platform-dump';
import { isUuid } from './opened-backup';

export const PLATFORM_DB_USER = 'fluicloud';
export const PLATFORM_DB = 'fluicloud';

/** The roles the identity provider signs in with, and the key holding each password. */
export const IDENTITY_DB_ROLES: Record<string, string> = {
  zitadel_admin: 'db-admin-password',
  zitadel_user: 'db-user-password',
};

export function quoteLiteral(value: string): string {
  if (value.includes('\0')) throw new Error('A value holds a NUL byte.');
  return `'${value.replaceAll("'", "''")}'`;
}

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function uuidLiteral(id: string): string {
  if (!isUuid(id)) throw new Error(`Not a cluster id: ${id}`);
  return `'${id}'`;
}

export interface InstallationState {
  previousRowPresent: boolean;
  previousRowRetired: boolean;
  otherClusters: number;
  ownApplications: number;
}

export function installationStateSql(
  ownId: string,
  previousId: string,
): string {
  const own = uuidLiteral(ownId);
  const previous = uuidLiteral(previousId);
  return [
    'SELECT',
    `  (SELECT count(*) FROM infrastructure_clusters WHERE id = ${previous}),`,
    `  (SELECT count(*) FROM infrastructure_clusters WHERE id = ${previous} AND ("deletedAt" IS NOT NULL OR status IN ('deleted', 'lost'))),`,
    `  (SELECT count(*) FROM infrastructure_clusters WHERE id NOT IN (${own}, ${previous}) AND "deletedAt" IS NULL),`,
    `  (SELECT count(*) FROM applications WHERE "deletedAt" IS NULL AND kind::text <> 'SYSTEM' AND "ownerKind" IS DISTINCT FROM 'platform' AND "clusterId" <> ${previous});`,
  ].join('\n');
}

export function parseInstallationState(output: string): InstallationState {
  const fields = output.trim().split('|').map(Number);
  if (fields.length !== 4 || fields.some((n) => !Number.isInteger(n))) {
    throw new Error(`Unexpected answer from the database: ${output.trim()}`);
  }
  const [present, retired, clusters, apps] = fields;
  return {
    previousRowPresent: present > 0,
    previousRowRetired: retired > 0,
    otherClusters: clusters,
    ownApplications: apps,
  };
}

export function existingDatabasesSql(): string {
  return 'SELECT datname FROM pg_database WHERE NOT datistemplate;';
}

export function existingRolesSql(): string {
  return 'SELECT rolname FROM pg_roles;';
}

export function listOutput(output: string): string[] {
  return output
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * The dump drops each database before recreating it, which fails while anything
 * is connected; refusing new connections first keeps a pod that restarts on its
 * own from slipping back in between the termination and the drop.
 */
export function quiesceDatabasesSql(databases: string[]): string {
  if (databases.length === 0) return 'SELECT 1;';
  const names = databases.map(quoteLiteral).join(', ');
  return [
    ...databases.map(
      (db) => `ALTER DATABASE ${quoteIdent(db)} WITH ALLOW_CONNECTIONS false;`,
    ),
    `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname IN (${names}) AND pid <> pg_backend_pid();`,
  ].join('\n');
}

export function allowConnectionsSql(databases: string[]): string {
  if (databases.length === 0) return 'SELECT 1;';
  return databases
    .map(
      (db) => `ALTER DATABASE ${quoteIdent(db)} WITH ALLOW_CONNECTIONS true;`,
    )
    .join('\n');
}

/** The dump recreates roles without passwords; these are the fresh installation's. */
export function rolePasswordsSql(passwords: Record<string, string>): string {
  return Object.entries(passwords)
    .map(
      ([role, password]) =>
        `ALTER ROLE ${quoteIdent(role)} WITH PASSWORD ${quoteLiteral(password)};`,
    )
    .join('\n');
}

export function retirePreviousControlSql(previousId: string): string {
  return [
    `UPDATE infrastructure_clusters SET "deletedAt" = now(), status = 'deleted'`,
    ` WHERE id = ${uuidLiteral(previousId)} AND "deletedAt" IS NULL;`,
    `SELECT count(*) FROM infrastructure_clusters WHERE id = ${uuidLiteral(previousId)} AND "deletedAt" IS NOT NULL;`,
  ].join('\n');
}

/**
 * The dump is taken while its own job runs, so the loaded records hold that job
 * unfinished. It is the backup this installation was rebuilt from: it
 * succeeded. Nothing is done without a valid time from the manifest.
 */
export function closeDumpJobSql(createdAt: string | undefined): string | null {
  const at = createdAt ? new Date(createdAt) : null;
  if (!at || Number.isNaN(at.getTime())) return null;
  const iso = at.toISOString();
  return [
    `UPDATE backup_jobs SET status = 'completed', "finishedAt" = '${iso}', "errorMessage" = NULL`,
    ` WHERE status::text IN ('pending', 'running', 'uploading', 'replicating')`,
    ` AND ("startedAt" IS NULL OR "startedAt" <= '${iso}')`,
    ` AND "policyId" IN (SELECT id FROM backup_policies WHERE "engineClass" = 'platform');`,
  ].join('\n');
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * A key file holds the same sealed bytes the record keeps as base64, so the
 * record of a key written before it was kept in the database gets its private
 * half back without opening it. Prints how many records were completed.
 */
export function sealKeyFilesSql(files: SecureKeyFile[]): string | null {
  const rows = files.filter(
    (f) =>
      f.relPath &&
      !f.relPath.startsWith('/') &&
      !f.relPath.split('/').includes('..') &&
      BASE64.test(f.contentBase64 ?? ''),
  );
  if (rows.length === 0) return null;
  const values = rows
    .map(
      (f) => `(${quoteLiteral(f.relPath)}, ${quoteLiteral(f.contentBase64)})`,
    )
    .join(',\n  ');
  return [
    `WITH files(rel, sealed) AS (VALUES\n  ${values}\n),`,
    `completed AS (`,
    `  UPDATE ssh_keys k SET "sealedPrivateKey" = f.sealed FROM files f`,
    `  WHERE k."sealedPrivateKey" IS NULL AND right(k."keyPath", length(f.rel) + 1) = '/' || f.rel`,
    `  RETURNING k.id`,
    `)`,
    `SELECT count(*) FROM completed;`,
  ].join('\n');
}

/**
 * The lost installation's SSH CA reaches, once, the servers that outlived it;
 * its record may keep only the public half, while the backup carries both.
 */
export function lostCaPrivateKeySql(
  publicKey: string,
  sealedPrivateKey: string,
): string | null {
  const [type, body] = publicKey.trim().split(/\s+/);
  if (!type || !body || !BASE64.test(sealedPrivateKey)) return null;
  const key = `${type} ${body}`;
  return [
    `UPDATE ca_keypairs SET "encryptedPrivateKey" = ${quoteLiteral(sealedPrivateKey)}`,
    ` WHERE "isActive" AND "encryptedPrivateKey" IS NULL`,
    ` AND split_part("publicKey", ' ', 1) || ' ' || split_part("publicKey", ' ', 2) = ${quoteLiteral(key)};`,
  ].join('\n');
}

export function unsealedKeysSql(): string {
  return `SELECT count(*) FROM ssh_keys WHERE "sealedPrivateKey" IS NULL;`;
}

/**
 * Opens the rebuild as an operation of the new installation, with apply done,
 * and prints its id; an open rebuild of the same lost cluster is reused.
 */
export function registerRebuildSql(input: {
  rebuildId: string;
  lostClusterId: string;
  ownClusterId: string;
  takenAt?: string;
  now: Date;
}): string {
  const initial: RebuildOperationState = {
    id: input.rebuildId,
    lostClusterId: input.lostClusterId,
    takenAt: validIso(input.takenAt),
    done: {},
    error: null,
  };
  const after = reportStep(initial, 'apply', { at: input.now });
  const metadata = {
    rebuild: after.state,
    operationSteps: rebuildOperationSteps(),
  };
  const lost = uuidLiteral(input.lostClusterId);
  return [
    `WITH existing AS (SELECT id FROM infrastructure_operations WHERE "operationType"::text = 'rebuild_installation' AND status::text = 'IN_PROGRESS' AND metadata::jsonb->'rebuild'->>'lostClusterId' = ${lost} LIMIT 1),`,
    ` created AS (INSERT INTO infrastructure_operations ("operationType", status, "resourceType", "resourceId", metadata, progress, "currentStep", "currentStepIndex", "totalSteps", "startedAt")`,
    ` SELECT 'rebuild_installation', 'IN_PROGRESS', 'cluster', ${uuidLiteral(input.ownClusterId)}, ${quoteLiteral(JSON.stringify(metadata))}, ${after.progress}, ${quoteLiteral(after.currentStep as string)}, ${after.currentStepIndex}, ${RECORDED_STEPS.length}, ${quoteLiteral(input.now.toISOString())}`,
    ` WHERE NOT EXISTS (SELECT 1 FROM existing) RETURNING id)`,
    `SELECT id FROM created UNION ALL SELECT id FROM existing;`,
  ].join('\n');
}

/** "Protect this cluster" is a promise about what is installed later, so it outlives the cluster it was made on. */
export function moveProtectionSql(
  lostClusterId: string,
  ownClusterId: string,
): string {
  const own = uuidLiteral(ownClusterId);
  return [
    `UPDATE backup_cluster_protections SET "clusterId" = ${own}, applications = '{}', "lastReconciledAt" = NULL`,
    ` WHERE "clusterId" = ${uuidLiteral(lostClusterId)}`,
    ` AND NOT EXISTS (SELECT 1 FROM backup_cluster_protections WHERE "clusterId" = ${own});`,
  ].join('\n');
}

function validIso(value?: string): string | null {
  const at = value ? new Date(value) : null;
  return at && !Number.isNaN(at.getTime()) ? at.toISOString() : null;
}

export function liveClusterSql(clusterId: string): string {
  return `SELECT count(*) FROM infrastructure_clusters WHERE id = ${uuidLiteral(clusterId)} AND "deletedAt" IS NULL;`;
}

/** One row per destination a running platform backup writes to: policy id, storage provider, accepted at the cluster's provider, endpoint. */
export function platformDestinationsSql(): string {
  return `SELECT p.id, d.provider, coalesce(p.metadata->>'sameProviderAck', 'false'), d.endpoint FROM backup_policies p JOIN backup_policy_destinations pd ON pd."policyId" = p.id AND pd.enabled JOIN backup_destinations d ON d.id = pd."destinationId" WHERE p."engineClass" = 'platform' AND p.enabled;`;
}

export interface LoadErrors {
  expected: string[];
  unexpected: string[];
}

/**
 * The dump also tries to drop and recreate the role the load runs as; both
 * statements fail and change nothing. Anything else is worth reading.
 */
export function classifyLoadErrors(output: string, user: string): LoadErrors {
  const expectedPatterns = [
    /current user cannot be dropped/,
    new RegExp(`role "${user}" already exists`),
  ];
  const errors = output
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /\bERROR:/.test(l));
  return {
    expected: errors.filter((l) => expectedPatterns.some((p) => p.test(l))),
    unexpected: errors.filter((l) => !expectedPatterns.some((p) => p.test(l))),
  };
}
