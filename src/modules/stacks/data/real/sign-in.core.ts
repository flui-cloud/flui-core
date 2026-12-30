import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import type { ApplicationEnvVar } from '../../../applications/interfaces/source-config.interface';
import type { DumpFamily } from '../../../backups/services/logical-dump.util';
import type { CopyInto } from './copy-scripts.core';

/** The variables of an application Flui can read itself. */
export const valuesOf = (
  { env }: Pick<ApplicationEntity, 'env'>,
  decrypt: (sealed: string) => string,
): Map<string, string> => {
  const readable = (v: ApplicationEnvVar) =>
    v.value && !v.pending && !v.externalSecretRef;
  return new Map(
    (env ?? [])
      .filter(readable)
      .map((v) => [v.name, v.secret ? decrypt(v.value) : v.value]),
  );
};

export const rootIn = (has: ReadonlyMap<string, string>): string | undefined =>
  has.get('MARIADB_ROOT_PASSWORD') || has.get('MYSQL_ROOT_PASSWORD');

export const declaredDatabase = (has: ReadonlyMap<string, string>): string =>
  has.get('POSTGRES_DB') || has.get('POSTGRES_USER') || 'postgres';

/** How to sign in to the database of an instance; null when its variables do not say it. */
export function signInTo(
  app: Pick<ApplicationEntity, 'slug' | 'port'>,
  has: ReadonlyMap<string, string>,
  namespace: string,
  family: DumpFamily,
): CopyInto | null {
  const first = (...names: string[]) =>
    names.map((n) => has.get(n)).find(Boolean);
  const at = {
    host: `${app.slug}-svc.${namespace}.svc.cluster.local`,
    port: app.port || family.defaultPort,
  };
  const root = rootIn(has);
  const into =
    family.name === 'postgres'
      ? {
          ...at,
          user: first('POSTGRES_USER') ?? 'postgres',
          database: declaredDatabase(has),
          password: first('POSTGRES_PASSWORD'),
        }
      : {
          ...at,
          user: root ? 'root' : first('MARIADB_USER', 'MYSQL_USER'),
          database: first('MARIADB_DATABASE', 'MYSQL_DATABASE'),
          password: root ?? first('MARIADB_PASSWORD', 'MYSQL_PASSWORD'),
          app: first('MARIADB_USER', 'MYSQL_USER'),
        };
  return into.user && into.database && into.password
    ? (into as CopyInto)
    : null;
}
