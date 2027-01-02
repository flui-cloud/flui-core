import {
  IDENTITY_DB_ROLES,
  PLATFORM_DB,
  PLATFORM_DB_USER,
  allowConnectionsSql,
  classifyLoadErrors,
  closeDumpJobSql,
  existingDatabasesSql,
  existingRolesSql,
  listOutput,
  lostCaPrivateKeySql,
  liveClusterSql,
  platformDestinationsSql,
  quiesceDatabasesSql,
  moveProtectionSql,
  registerRebuildSql,
  sealKeyFilesSql,
  unsealedKeysSql,
  retirePreviousControlSql,
  rolePasswordsSql,
} from './apply-sql';
import { fluiCommand } from '../flui-command';
import {
  API,
  ApplyProgress,
  ApplyResult,
  ApplyStopped,
  AuthMode,
  ControlPlane,
  IDENTITY,
  IDENTITY_FILE,
  IDENTITY_SECRETS,
  PLATFORM_SECRETS,
  PLATFORM_SECRETS_FILE,
  SERVER_DB,
  WEB,
} from './control-plane';
import { OpenedBackup } from './opened-backup';
import { sealWithKey } from './seal';
import { platformPlacementWarning } from './platform-placement';
import { formatStep } from '../install-progress';

export async function applyBackup(
  cp: ControlPlane,
  backup: OpenedBackup,
  opts: {
    ownClusterId: string;
    ownProvider?: string | null;
    authMode: AuthMode;
    rebuildId: string;
    now?: () => Date;
  },
  outer: ApplyProgress,
): Promise<ApplyResult> {
  const warnings: string[] = [];
  const carriesIdentity = backup.databases.includes(IDENTITY);
  const mayRealign =
    opts.authMode === 'oidc' &&
    carriesIdentity &&
    !!backup.zitadelPat &&
    (await cp.replicas(IDENTITY)) !== null;
  const progress = numbered(
    outer,
    5 + (carriesIdentity ? 1 : 0) + (mayRealign ? 1 : 0),
  );

  const stopping = 'Stopping the API and the identity provider';
  progress.step(stopping);
  const { apiReplicas, identityReplicas } = await stopServices(cp);
  progress.done(stopping);

  const loading = 'Loading the control-plane database';
  progress.step(loading);
  const errors = await loadDatabase(cp, backup);
  progress.done(loading);

  if (backup.databases.includes(IDENTITY)) {
    const roles = 'Giving the identity provider its database passwords back';
    progress.step(roles);
    await restoreIdentityRolePasswords(cp, warnings);
    progress.done(roles);
  }

  const retiring = `Retiring the previous control cluster ${backup.masterEnvId}`;
  progress.step(retiring);
  const retired = listOutput(
    await cp.psql(PLATFORM_DB, retirePreviousControlSql(backup.masterEnvId)),
  );
  if (retired.at(-1) !== '1') {
    throw new ApplyStopped(
      `The load left no record of ${backup.masterEnvId}, which the backup holds: the backup did not reach the database. The API and the identity provider stay stopped; run the command again.`,
    );
  }
  const closeDumpJob = closeDumpJobSql(backup.createdAt);
  if (closeDumpJob) await cp.psql(PLATFORM_DB, closeDumpJob);
  progress.done(retiring);

  const keys = 'Putting back the keys that live only in the cluster';
  progress.step(keys);
  const realignSignIn =
    opts.authMode === 'oidc' &&
    identityReplicas !== null &&
    backup.databases.includes(IDENTITY) &&
    !!backup.zitadelPat;
  await restoreClusterKeys(
    cp,
    backup,
    { realignSignIn, hasIdentity: identityReplicas !== null },
    warnings,
  );
  await sealKeyFiles(cp, backup, warnings);
  await keepLostCaPrivateKey(cp, backup);
  progress.done(keys);

  const starting = 'Starting the identity provider and the API';
  progress.step(starting);
  await startServices(cp, { apiReplicas, identityReplicas }, warnings);
  progress.done(starting);

  const rebuildOperationId = await registerRebuild(cp, backup, opts, warnings);
  await moveProtection(cp, backup.masterEnvId, opts.ownClusterId, warnings);

  let signInRealigned: boolean | null = null;
  if (realignSignIn) {
    const realign =
      'Waiting for sign-in to be set up against the restored identity provider';
    progress.step(realign);
    signInRealigned = await realignWebSignIn(cp, warnings);
    progress.done(realign);
  }

  const ownRow = listOutput(
    await cp.psql(PLATFORM_DB, liveClusterSql(opts.ownClusterId)),
  );
  const placement = platformPlacementWarning(
    opts.ownProvider,
    listOutput(await cp.psql(PLATFORM_DB, platformDestinationsSql())),
  );
  if (placement) warnings.push(placement);

  return {
    unexpectedLoadErrors: errors.unexpected,
    expectedLoadErrors: errors.expected.length,
    ownRowPresent: ownRow.at(-1) === '1',
    signInRealigned,
    rebuildOperationId,
    warnings,
  };
}

/** After the API started: its migrations are what let the installation record this kind of operation. */
async function registerRebuild(
  cp: ControlPlane,
  backup: OpenedBackup,
  opts: { ownClusterId: string; rebuildId: string; now?: () => Date },
  warnings: string[],
): Promise<string | null> {
  try {
    const id = listOutput(
      await cp.psql(
        PLATFORM_DB,
        registerRebuildSql({
          rebuildId: opts.rebuildId,
          lostClusterId: backup.masterEnvId,
          ownClusterId: opts.ownClusterId,
          takenAt: backup.createdAt,
          now: (opts.now ?? (() => new Date()))(),
        }),
      ),
    ).at(-1);
    return id || null;
  } catch (error) {
    warnings.push(
      `The installation could not record the rebuild as an operation, so its console and other computers will not see the next steps: ${(error as Error).message}`,
    );
    return null;
  }
}

/** After the API started, like the rebuild record: an older backup may not have the table yet. */
async function moveProtection(
  cp: ControlPlane,
  lostClusterId: string,
  ownClusterId: string,
  warnings: string[],
): Promise<void> {
  try {
    await cp.psql(PLATFORM_DB, moveProtectionSql(lostClusterId, ownClusterId));
  } catch (error) {
    warnings.push(
      `If backups were on for every application of the lost control cluster, turn them on again for this one: the setting could not be carried over (${(error as Error).message}).`,
    );
  }
}

/** Every step carries its number and the total, known before the first one starts. */
function numbered(progress: ApplyProgress, total: number): ApplyProgress {
  let index = 0;
  const shown = new Map<string, string>();
  return {
    step: (label) => {
      index += 1;
      const line = formatStep({ index, total, name: label });
      shown.set(label, line);
      progress.step(line);
    },
    done: (label) => progress.done(shown.get(label) ?? label),
  };
}

interface Replicas {
  apiReplicas: number;
  identityReplicas: number | null;
}

async function stopServices(cp: ControlPlane): Promise<Replicas> {
  const apiReplicas = await cp.replicas(API);
  const identityReplicas = await cp.replicas(IDENTITY);
  if (apiReplicas === null) {
    throw new ApplyStopped(`The installation has no ${API} deployment.`);
  }
  const deployments = identityReplicas === null ? [API] : [API, IDENTITY];
  for (const deployment of deployments) {
    await cp.scale(deployment, 0);
    await cp.removePods(deployment);
  }
  return { apiReplicas, identityReplicas };
}

async function loadDatabase(
  cp: ControlPlane,
  backup: OpenedBackup,
): Promise<ReturnType<typeof classifyLoadErrors>> {
  const present = listOutput(await cp.psql(SERVER_DB, existingDatabasesSql()));
  const touched = backup.databases.filter((db) => present.includes(db));
  await cp.psql(SERVER_DB, quiesceDatabasesSql(touched));
  const output = await cp.loadDump(backup.sql());
  const errors = classifyLoadErrors(output, PLATFORM_DB_USER);
  const afterLoad = listOutput(
    await cp.psql(SERVER_DB, existingDatabasesSql()),
  );
  await cp.psql(
    SERVER_DB,
    allowConnectionsSql(touched.filter((db) => afterLoad.includes(db))),
  );
  if (errors.unexpected.length) {
    throw new ApplyStopped(
      `The load reported ${errors.unexpected.length} error(s) it should not have. The API and the identity provider stay stopped; read them, then run the command again with --force.`,
      errors.unexpected,
    );
  }
  if (!afterLoad.includes(PLATFORM_DB)) {
    throw new ApplyStopped(
      `The load finished without a ${PLATFORM_DB} database. The API and the identity provider stay stopped.`,
    );
  }
  return errors;
}

async function startServices(
  cp: ControlPlane,
  { apiReplicas, identityReplicas }: Replicas,
  warnings: string[],
): Promise<void> {
  if (identityReplicas !== null) {
    await cp.scale(IDENTITY, Math.max(identityReplicas, 1));
    if (!(await cp.waitReady(IDENTITY, 600_000))) {
      warnings.push(
        'The identity provider did not report ready within 10 minutes.',
      );
    }
  }
  await cp.scale(API, Math.max(apiReplicas, 1));
  if (!(await cp.waitReady(API, 600_000))) {
    throw new ApplyStopped(
      `The API did not report ready within 10 minutes after the load. Read its log in the console or with \`${fluiCommand('logs')}\`.`,
    );
  }
}

async function realignWebSignIn(
  cp: ControlPlane,
  warnings: string[],
): Promise<boolean> {
  const realigned = await waitForAudience(cp);
  if (realigned) {
    await cp.restart(WEB);
  } else {
    warnings.push(
      "Sign-in was not set up again within 5 minutes; the console may still offer the fresh installation's sign-in.",
    );
  }
  return realigned;
}

async function restoreIdentityRolePasswords(
  cp: ControlPlane,
  warnings: string[],
): Promise<void> {
  const secrets = await cp.readSecret(IDENTITY_SECRETS);
  const roles = listOutput(await cp.psql(SERVER_DB, existingRolesSql()));
  const passwords: Record<string, string> = {};
  for (const [role, key] of Object.entries(IDENTITY_DB_ROLES)) {
    if (roles.includes(role) && secrets?.[key]) passwords[role] = secrets[key];
  }
  if (Object.keys(passwords).length === 0) {
    warnings.push(
      "The identity provider's database roles or their passwords were not found; it may not be able to reach its database.",
    );
    return;
  }
  await cp.psql(SERVER_DB, rolePasswordsSql(passwords));
}

async function restoreClusterKeys(
  cp: ControlPlane,
  backup: OpenedBackup,
  opts: { realignSignIn: boolean; hasIdentity: boolean },
  warnings: string[],
): Promise<void> {
  const platform: Record<string, string> = {};
  if (backup.sshKeyEncryptionKey) {
    platform.SSH_KEY_ENCRYPTION_KEY = backup.sshKeyEncryptionKey;
  }
  if (opts.realignSignIn && backup.zitadelPat) {
    platform.ZITADEL_SERVICE_ACCOUNT_PAT = backup.zitadelPat;
    platform.OIDC_AUDIENCE = '';
  }
  if (Object.keys(platform).length) {
    await cp.patchSecret(PLATFORM_SECRETS, platform);
  }
  if (backup.sshKeyEncryptionKey) {
    await declare(
      cp,
      PLATFORM_SECRETS_FILE,
      { SSH_KEY_ENCRYPTION_KEY: backup.sshKeyEncryptionKey },
      warnings,
    );
  }
  if (opts.hasIdentity && backup.zitadelMasterkey) {
    await cp.patchSecret(IDENTITY_SECRETS, {
      masterkey: backup.zitadelMasterkey,
    });
    await declare(
      cp,
      IDENTITY_FILE,
      { masterkey: backup.zitadelMasterkey },
      warnings,
    );
  }
}

async function sealKeyFiles(
  cp: ControlPlane,
  backup: OpenedBackup,
  warnings: string[],
): Promise<void> {
  const sql = sealKeyFilesSql(backup.secureKeys);
  if (sql) await cp.psql(PLATFORM_DB, sql);
  const unsealed = Number(
    listOutput(await cp.psql(PLATFORM_DB, unsealedKeysSql())).at(-1) ?? 0,
  );
  if (unsealed > 0) {
    warnings.push(
      `${unsealed} SSH ${unsealed === 1 ? 'key has' : 'keys have'} no private half in the backup, so the servers that trust only ${unsealed === 1 ? 'it' : 'them'} cannot be reached with ${unsealed === 1 ? 'it' : 'them'}. Add a new key under SSH keys in the console and remove the old one.`,
    );
  }
}

async function keepLostCaPrivateKey(
  cp: ControlPlane,
  backup: OpenedBackup,
): Promise<void> {
  if (!backup.sshCa?.publicKey || !backup.sshKeyEncryptionKey) return;
  const sql = lostCaPrivateKeySql(
    backup.sshCa.publicKey,
    sealWithKey(backup.sshKeyEncryptionKey, backup.sshCa.privateKey),
  );
  if (sql) await cp.psql(PLATFORM_DB, sql);
}

async function declare(
  cp: ControlPlane,
  file: string,
  values: Record<string, string>,
  warnings: string[],
): Promise<void> {
  try {
    await cp.declareInMasterFile(file, values);
  } catch (error) {
    warnings.push(
      `The cluster holds the restored keys, but ${file} on the master still names the fresh installation's, and a later change to that file would bring them back: ${(error as Error).message}`,
    );
  }
}

async function waitForAudience(cp: ControlPlane): Promise<boolean> {
  for (let waited = 0; waited < 300_000; waited += 5_000) {
    const secrets = await cp.readSecret(PLATFORM_SECRETS);
    if (secrets?.OIDC_AUDIENCE) return true;
    await cp.sleep(5_000);
  }
  return false;
}
