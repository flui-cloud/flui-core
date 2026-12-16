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

export function liveClusterSql(clusterId: string): string {
  return `SELECT count(*) FROM infrastructure_clusters WHERE id = ${uuidLiteral(clusterId)} AND "deletedAt" IS NULL;`;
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
