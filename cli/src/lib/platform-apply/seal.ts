import type { ConfigService } from '@nestjs/config';
import { KeyStorageService } from 'src/modules/access/services/key-storage.service';

/** Seals a secret the way the installation running with `keyHex` does, so it can open it. */
export function sealWithKey(keyHex: string, secret: string): string {
  const config = {
    get: (name: string, fallback?: string) =>
      name === 'SSH_KEY_ENCRYPTION_KEY' ? keyHex : fallback,
  } as unknown as ConfigService;
  return new KeyStorageService(config).encryptKeyToString(
    secret.replaceAll('\r\n', '\n').trimEnd() + '\n',
  );
}
