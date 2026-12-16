import {
  parsePlatformKeyHex,
  platformKeyFingerprint,
} from 'src/modules/shared/encryption/platform-cipher';

export const RESTORE_KEY_VAR = 'FLUI_RESTORE_ENCRYPTION_KEY';

/**
 * The key a rebuilt installation must run with: the one its restored rows
 * were sealed with. `flui backup platform restore` writes it into
 * install-keys.env under this name. Null when the variable is not set.
 */
export function readRestoreEncryptionKey(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const value = env[RESTORE_KEY_VAR]?.trim();
  if (!value) return null;
  if (!parsePlatformKeyHex(value)) {
    throw new Error(
      `${RESTORE_KEY_VAR} must be the 64-character hex key from install-keys.env`,
    );
  }
  return value.toLowerCase();
}

/** The line `flui env create` prints when it takes the key; never the key itself. */
export function restoreKeyNotice(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const key = readRestoreEncryptionKey(env);
  if (!key) return null;
  const fingerprint = platformKeyFingerprint(parsePlatformKeyHex(key));
  return `Using the encryption key from ${RESTORE_KEY_VAR} (fingerprint ${fingerprint})`;
}
