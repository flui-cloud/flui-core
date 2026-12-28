import { ApiTokenRepository } from '../../access/repositories/api-token.repository';
import { ApiTokenEntity } from '../../access/entities/api-token.entity';
import { CredentialPurpose } from '../../access/enums/credential-purpose.enum';
import { KeyStorageService } from '../../access/services/key-storage.service';
import { CredentialType } from '../../management/entities/credentials.entity';
import { CloudProvider } from '../enums/cloud-provider.enum';

export const ACCOUNT_KEY_WARNING =
  'Backups on Scaleway use the key of the whole account, and a copy of it is kept beside every database they protect. ' +
  'Connect a key that only reaches storage with `flui provider connect scaleway --for storage`.';

export interface KeyPair {
  accessKey: string;
  secretKey: string;
}

export type StorageKeySource = 'storage' | 'account';

export async function findKeyPair(
  tokens: ApiTokenRepository,
  provider: CloudProvider,
  purpose: CredentialPurpose,
): Promise<ApiTokenEntity | null> {
  const saved = await tokens.findByProviderAndPurpose(provider, purpose);
  return (
    saved?.find(
      (t) => t.credential_type === CredentialType.ACCESS_KEY_SECRET,
    ) ?? null
  );
}

/** The key made for storage when there is one, the account key otherwise. */
export async function findScalewayStorageKey(
  tokens: ApiTokenRepository,
): Promise<{ token: ApiTokenEntity; source: StorageKeySource } | null> {
  const storage = await findKeyPair(
    tokens,
    CloudProvider.SCALEWAY,
    CredentialPurpose.OBJECT_STORAGE,
  );
  if (storage) return { token: storage, source: 'storage' };
  const account = await findKeyPair(
    tokens,
    CloudProvider.SCALEWAY,
    CredentialPurpose.COMPUTE,
  );
  return account ? { token: account, source: 'account' } : null;
}

export function readKeyPair(
  keyStorage: KeyStorageService,
  token: ApiTokenEntity,
): KeyPair {
  return {
    accessKey: token.encrypted_access_key
      ? keyStorage.decryptKeyFromString(token.encrypted_access_key)
      : '',
    secretKey: keyStorage.decryptKeyFromString(token.encrypted_token),
  };
}
