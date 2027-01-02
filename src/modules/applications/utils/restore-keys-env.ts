import type { CompanionsSpec } from '../services/application-manifest-generator.service';
import type { ApplicationEnvVar } from '../interfaces/source-config.interface';
import { renderableEnv } from './env-write.util';

/**
 * What the database itself is given: while it is brought back from a backup,
 * the keys of the storage are only for what fills its disk before it starts,
 * which is given all of its variables apart.
 */
export function withoutRestoreKeys(
  env: ApplicationEnvVar[],
  { initContainers }: CompanionsSpec,
): ApplicationEnvVar[] {
  const isRestored = env.some(
    (e) => e.name === 'FLUI_MARIADB_RESTORE' && e.value === '1',
  );
  if (!isRestored || !initContainers?.some((c) => c.inheritAppEnv)) return env;
  return env.filter((e) => !(e.secret && e.name.startsWith('FLUI_MARIADB_')));
}

/** The variables the application's own container is given. */
export function renderedEnvOf(app: {
  env?: ApplicationEnvVar[] | null;
  companions?: CompanionsSpec | null;
}): ApplicationEnvVar[] {
  return withoutRestoreKeys(renderableEnv(app.env), app.companions ?? {});
}
