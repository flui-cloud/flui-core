import { loadAge } from '../platform-apply/sealed-backup';
import {
  RecoveryCopyRecord,
  SealedPlatformIdentity,
} from '../vault/sealed-platform-identity';

export type KeptPlatformKey = 'kept' | 'already' | 'none';

/** A recovery copy that exists already: the one opened, or the one the other profile wrote. */
export type KnownRecoveryCopy = Pick<RecoveryCopyRecord, 'path'> &
  Partial<RecoveryCopyRecord>;

/**
 * Seals the platform keys the rebuild opened into the vault of the new
 * installation's profile, so that profile can open the next backups and
 * `backup platform status` finds the key there. A recovery copy that holds this
 * key is recorded as its copy.
 */
export async function keepPlatformKey(
  vault: SealedPlatformIdentity,
  identities: string[],
  copy?: KnownRecoveryCopy | null,
): Promise<KeptPlatformKey> {
  const keys = identities.map((i) => i.trim()).filter(Boolean);
  if (keys.length === 0) return 'none';
  const age = await loadAge();
  const current = await age.identityToRecipient(keys[0]);
  if (vault.exists() && vault.recipient() === current) {
    recordCopy(vault, copy, current);
    return 'already';
  }
  for (const key of [...keys].reverse()) {
    vault.store(key, await age.identityToRecipient(key));
  }
  recordCopy(vault, copy, current);
  return 'kept';
}

function recordCopy(
  vault: SealedPlatformIdentity,
  copy: KnownRecoveryCopy | null | undefined,
  recipient: string,
): void {
  if (!copy || vault.recoveryCopy()) return;
  if (copy.recipient && copy.recipient !== recipient) return;
  vault.recordRecoveryCopy(copy.path, recipient, copy.storage, copy.writtenAt);
}
