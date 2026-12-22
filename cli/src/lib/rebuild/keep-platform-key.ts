import { loadAge } from '../platform-apply/sealed-backup';
import { SealedPlatformIdentity } from '../vault/sealed-platform-identity';

export type KeptPlatformKey = 'kept' | 'already' | 'none';

/**
 * Seals the platform keys the rebuild opened into the vault of the new
 * installation's profile, so that profile can open the next backups and
 * `backup platform status` finds the key there. The recovery copy the keys came
 * from is recorded as this key's copy.
 */
export async function keepPlatformKey(
  vault: SealedPlatformIdentity,
  identities: string[],
  recoveryCopyPath?: string,
): Promise<KeptPlatformKey> {
  const keys = identities.map((i) => i.trim()).filter(Boolean);
  if (keys.length === 0) return 'none';
  const age = await loadAge();
  const current = await age.identityToRecipient(keys[0]);
  if (vault.exists() && vault.recipient() === current) {
    recordCopy(vault, recoveryCopyPath, current);
    return 'already';
  }
  for (const key of [...keys].reverse()) {
    vault.store(key, await age.identityToRecipient(key));
  }
  recordCopy(vault, recoveryCopyPath, current);
  return 'kept';
}

function recordCopy(
  vault: SealedPlatformIdentity,
  path: string | undefined,
  recipient: string,
): void {
  if (path && !vault.recoveryCopy()) vault.recordRecoveryCopy(path, recipient);
}
