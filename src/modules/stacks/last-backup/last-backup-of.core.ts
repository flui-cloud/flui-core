import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { LastBackup } from '../../backups/services/last-backups.service';
import { backupSourceOf } from '../../backups/utils/restore-entry.util';
import { nameOf } from '../removal/removal-scope';
import type { StackInstanceEntity } from '../entities/stack-instance.entity';
import type {
  LastBackupOf,
  LastBackupRun,
  LastBackupWanted,
} from './last-backup.core';

export const installedImage = ({
  imageRef,
  sourceConfig,
}: Pick<ApplicationEntity, 'imageRef' | 'sourceConfig'>): string | undefined =>
  imageRef ||
  (sourceConfig?.type === 'docker_image' ? sourceConfig.imageRef : undefined);

/** The names a new database signs in with, as those of any other backup of it. */
function identitiesOf(
  has: ReadonlyMap<string, string>,
  engine: LastBackup['engine'],
): LastBackup['identities'] {
  const first = (...names: string[]) =>
    names.map((name) => has.get(name)).find(Boolean);
  if (engine === 'mariadb-dump') {
    return {
      user: first('MARIADB_USER', 'MYSQL_USER') ?? 'root',
      database: first('MARIADB_DATABASE', 'MYSQL_DATABASE') ?? '',
    };
  }
  const user = first('POSTGRES_USER') ?? 'postgres';
  return { user, database: first('POSTGRES_DB') ?? user };
}

/** The record of one of them, the same each time it is asked for. */
export function backupOf(
  asked: LastBackupWanted,
  instance: StackInstanceEntity,
  app: ApplicationEntity | null,
  has: ReadonlyMap<string, string>,
  of: LastBackupOf,
  run: LastBackupRun,
): LastBackup {
  const pull = instance.origin?.pullRequest;
  return {
    id: run.id,
    jobId: run.jobId,
    userId: asked.by,
    clusterId: instance.clusterId,
    applicationId: of.applicationId,
    destinationId: of.destinationId,
    engine: of.engine,
    engineRef: run.label,
    identities: identitiesOf(has, of.engine),
    source: app ? backupSourceOf(app) : {},
    origin: {
      instanceId: instance.id,
      code: instance.code,
      stack: asked.stack,
      component: app ? nameOf(app) : of.name,
      ...(pull
        ? { pullRequest: { repository: pull.repository, number: pull.number } }
        : {}),
    },
  };
}
