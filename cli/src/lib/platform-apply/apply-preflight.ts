import { timingSafeEqual } from 'node:crypto';
import {
  InstallationState,
  PLATFORM_DB,
  existingDatabasesSql,
  installationStateSql,
  listOutput,
  parseInstallationState,
} from './apply-sql';
import {
  AuthMode,
  ControlPlane,
  IDENTITY,
  PLATFORM_SECRETS,
  SERVER_DB,
} from './control-plane';
import { OpenedBackup } from './opened-backup';

export interface Preflight {
  authMode: AuthMode;
  state: InstallationState | 'interrupted';
  refusal?: string;
  /** Holds unless --force: the installation already has records of its own. */
  needsForce?: string;
  warnings: string[];
}

function sameKey(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function preflight(
  cp: ControlPlane,
  backup: OpenedBackup,
  ownClusterId: string,
): Promise<Preflight> {
  const authMode: AuthMode =
    (await cp.readConfig('flui-api-config', 'AUTH_MODE')) === 'oidc'
      ? 'oidc'
      : 'local';
  const warnings: string[] = [];
  const result = (extra: Partial<Preflight>): Preflight => ({
    authMode,
    state: 'interrupted',
    warnings,
    ...extra,
  });

  if (backup.masterEnvId === ownClusterId) {
    return result({
      refusal:
        'This backup was taken from this installation. Apply it to a fresh installation, never to the one it came from.',
    });
  }

  const secrets = await cp.readSecret(PLATFORM_SECRETS);
  if (!secrets?.ENCRYPTION_KEY) {
    return result({
      refusal: `The installation has no ${PLATFORM_SECRETS} with an encryption key; it is not a Flui control plane, or it is still installing.`,
    });
  }
  if (!sameKey(secrets.ENCRYPTION_KEY, backup.encryptionKey)) {
    return result({
      refusal:
        'This installation was created with another encryption key, so every record in the backup would be unreadable here. Create it again with FLUI_RESTORE_ENCRYPTION_KEY from install-keys.env.',
    });
  }

  const carriesIdentity = backup.databases.includes(IDENTITY);
  if (carriesIdentity && !backup.zitadelMasterkey) {
    return result({
      refusal:
        'The backup carries the identity database but not its masterkey, so no user and no sign-in client could be read back. Open a backup that has it.',
    });
  }
  if (authMode === 'oidc' && carriesIdentity && !backup.zitadelPat) {
    warnings.push(
      'The backup has no service account token for the identity provider: sign-in settings cannot be realigned on their own after the load.',
    );
  }
  if (backup.hasSecureKeys) {
    warnings.push(
      'The backup carries files of the API key directory (secure-keys/). This command does not put them back.',
    );
  }

  let state: InstallationState | 'interrupted';
  try {
    const databases = listOutput(
      await cp.psql(SERVER_DB, existingDatabasesSql()),
    );
    state = databases.includes(PLATFORM_DB)
      ? parseInstallationState(
          await cp.psql(
            PLATFORM_DB,
            installationStateSql(ownClusterId, backup.masterEnvId),
          ),
        )
      : 'interrupted';
  } catch {
    state = 'interrupted';
  }

  if (state === 'interrupted') {
    return result({
      state,
      needsForce:
        'The control-plane database cannot be read as it is: an earlier apply may have stopped half-way. Pass --force to load the backup again.',
    });
  }
  if (state.previousRowPresent) {
    return result({
      state,
      needsForce: `This installation already holds the records of ${backup.masterEnvId}: the backup was applied before. Pass --force to load it again.`,
    });
  }
  if (state.otherClusters > 0 || state.ownApplications > 0) {
    return result({
      state,
      needsForce: `This installation is not fresh: it has ${state.otherClusters} other cluster(s) and ${state.ownApplications} application(s) of its own, and the load replaces them. Pass --force to go on.`,
    });
  }
  return result({ state });
}
