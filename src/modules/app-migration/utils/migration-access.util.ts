import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationsRepository } from '../../applications/repositories/applications.repository';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { hasApplicationLimits } from '../../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';

export interface MigrationAccessLookups {
  access: ApplicationAccessService;
  applications: ApplicationsRepository;
}

/** What each kind of migration records about whose it is and what it moves. */
interface MigrationRow {
  userId: string;
  srcAppId?: string;
  appId?: string;
  dbAppId?: string;
}

/**
 * The migrations whose applications the caller may read. Once none of them
 * exists any more, a migration belongs to whoever started it.
 */
export async function readableMigrations<T extends MigrationRow>(
  user: AuthenticatedUser,
  migrations: T[],
  { access, applications }: MigrationAccessLookups,
): Promise<T[]> {
  const sources = await applications.findByIdsLite([
    ...new Set(migrations.flatMap(movedIds)),
  ]);
  const readable = new Map<string, boolean>();
  for (const app of sources) {
    readable.set(app.id, await access.can(user, IAM_PERMISSION.APP_READ, app));
  }
  return migrations.filter((migration) => {
    const answers = movedIds(migration)
      .map((id) => readable.get(id))
      .filter((answer) => answer !== undefined);
    if (answers.length > 0) return answers.every(Boolean);
    if (hasApplicationLimits(user)) return false;
    return !!user.isAdmin || migration.userId === user.userId;
  });
}

/** True when the caller may see this migration. */
export async function mayReadMigration(
  user: AuthenticatedUser,
  migration: MigrationRow,
  lookups: MigrationAccessLookups,
): Promise<boolean> {
  return (await readableMigrations(user, [migration], lookups)).length > 0;
}

/** Throws unless the caller may move what an already readable migration moves. */
export async function assertMayDriveMigration(
  user: AuthenticatedUser,
  migration: MigrationRow & { targetClusterId: string },
  { access, applications }: MigrationAccessLookups,
): Promise<void> {
  const sources: ApplicationEntity[] = await applications.findByIdsLite(
    movedIds(migration),
  );
  for (const app of sources) {
    await access.assertCanMigrate(user, app, migration.targetClusterId);
  }
}

function movedIds(migration: MigrationRow): string[] {
  return [migration.srcAppId, migration.appId, migration.dbAppId].filter(
    (id): id is string => !!id,
  );
}
