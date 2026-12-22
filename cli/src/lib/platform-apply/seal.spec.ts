import type { ConfigService } from '@nestjs/config';
import { KeyStorageService } from 'src/modules/access/services/key-storage.service';
import { sealWithKey } from './seal';

const KEY = 'a'.repeat(64);

describe('sealWithKey', () => {
  it('seals what the installation running with the same key opens', () => {
    const sealed = sealWithKey(KEY, 'private-key');
    const installation = new KeyStorageService({
      get: (name: string, fallback?: string) =>
        name === 'SSH_KEY_ENCRYPTION_KEY' ? KEY : fallback,
    } as unknown as ConfigService);
    expect(installation.decryptKeyFromString(sealed)).toBe('private-key\n');
  });
});
