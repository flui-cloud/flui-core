export interface RestoreVersions {
  engine?: string | null;
  /** The server's version when the backup was taken, as it reported it. */
  backup?: string | null;
  /** The server the backup would go into. */
  server?: string | null;
  /** Loaded through the running server, rather than laid down as its files. */
  loadedAsDump: boolean;
}

/** PostgreSQL counted its major version in two numbers up to 9.6. */
export function serverMajor(version?: string | null): number | null {
  const m = /^\s*(\d+)(?:\.(\d+))?/.exec(version ?? '');
  if (!m) return null;
  return m[1] === '9' && m[2] ? Number(`9.${m[2]}`) : Number(m[1]);
}

/** MariaDB numbers its release series with two: 11.4 and 11.8 are as far apart as 11 and 12. An image tag may give only the first. */
function mariadbSeries(version?: string | null): number[] | null {
  const m = /^\s*(\d+)(?:\.(\d+))?/.exec(version ?? '');
  return m ? m.slice(1).filter(Boolean).map(Number) : null;
}

/**
 * Only for images whose tag is known to be the server's version: a team's own
 * image numbers its builds, and reading that as a version refuses restores
 * that work.
 */
const VERSIONED_IMAGES = new Set([
  'postgres',
  'flui-postgres',
  'pgvector',
  'mariadb',
]);

export function imageServerVersion(ref?: string | null): string | undefined {
  const [name, tag] = (ref ?? '').split('@')[0].split('/').pop()!.split(':');
  if (!tag || !VERSIONED_IMAGES.has(name)) return undefined;
  return /^(?:pg)?(\d+(?:\.\d+)*)/.exec(tag)?.[1];
}

/**
 * Why this restore cannot work, in words a person can act on, or null. Only
 * the files of a PostgreSQL never open in another version: everything else is
 * tried, and said, as it may well work and the original stays as it is.
 */
export function restoreVersionProblem(v: RestoreVersions): string | null {
  const backup = serverMajor(v.backup);
  const server = serverMajor(v.server);
  if (backup === null || server === null || server === backup) return null;
  if (v.loadedAsDump || v.engine?.startsWith('mariadb')) return null;
  return (
    `This backup was taken from version ${backup} of the database and the one it would go into runs version ${server}. ` +
    `A continuous backup opens only in the version it was taken from, so it has to be restored into version ${backup}.`
  );
}

/** What to say of a backup that goes into an earlier version, which may not read it. */
export function olderServerNote(v: RestoreVersions): string | null {
  const mariadb = v.engine?.startsWith('mariadb');
  const from = mariadb ? mariadbSeries(v.backup) : [serverMajor(v.backup)];
  const into = mariadb ? mariadbSeries(v.server) : [serverMajor(v.server)];
  if (!from?.[0] || !into?.[0]) return null;
  if (!mariadb && !v.loadedAsDump) return null;
  const older =
    into[0] < from[0] ||
    (into[0] === from[0] && (into[1] ?? Infinity) < (from[1] ?? 0));
  if (!older) return null;
  return (
    `This backup was taken from version ${from.join('.')} of the database and goes into version ${into.join('.')}. ` +
    `That often works, but if the restore fails, use version ${from.join('.')} or later.`
  );
}

/** MariaDB opens what an earlier version wrote and upgrades it, and there is no way back. */
export function laterServerNote(v: RestoreVersions): string | null {
  const backup = serverMajor(v.backup);
  const server = serverMajor(v.server);
  if (!v.engine?.startsWith('mariadb') || backup === null) return null;
  if (server === null || server <= backup) return null;
  return (
    `This backup was taken from version ${backup} of the database and goes into version ${v.server}, which upgrades the data. ` +
    'Check what uses it before you replace the original.'
  );
}

/** For the log: this restore goes ahead without the comparison. */
export function uncheckedVersionNote(v: RestoreVersions): string | null {
  return serverMajor(v.backup) === null || serverMajor(v.server) === null
    ? `restoring without comparing database versions (backup: ${v.backup || 'unknown'}, server: ${v.server || 'unknown'})`
    : null;
}
