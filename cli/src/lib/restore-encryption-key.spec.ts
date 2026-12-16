import { createHash } from 'node:crypto';
import {
  readRestoreEncryptionKey,
  restoreKeyNotice,
} from './restore-encryption-key';

const KEY = 'AB'.repeat(32);

describe('restoreKeyNotice', () => {
  it('names the variable and a fingerprint, never the key', () => {
    const line = restoreKeyNotice({ FLUI_RESTORE_ENCRYPTION_KEY: KEY });
    const expected = createHash('sha256')
      .update(Buffer.from(KEY, 'hex'))
      .digest('hex')
      .slice(0, 16);

    expect(line).toBe(
      `Using the encryption key from FLUI_RESTORE_ENCRYPTION_KEY (fingerprint ${expected})`,
    );
    expect(line).not.toContain(KEY);
    expect(line).not.toContain(KEY.toLowerCase());
  });

  it('says nothing when the variable is not set', () => {
    expect(restoreKeyNotice({})).toBeNull();
    expect(restoreKeyNotice({ FLUI_RESTORE_ENCRYPTION_KEY: '  ' })).toBeNull();
  });

  it('refuses a value that is not the 64-character hex key', () => {
    expect(() =>
      restoreKeyNotice({ FLUI_RESTORE_ENCRYPTION_KEY: 'not-a-key' }),
    ).toThrow(/64-character hex key/);
  });
});

describe('readRestoreEncryptionKey', () => {
  it('returns the key trimmed and lowercased, as the cluster records it', () => {
    expect(
      readRestoreEncryptionKey({ FLUI_RESTORE_ENCRYPTION_KEY: ` ${KEY}\n` }),
    ).toBe(KEY.toLowerCase());
  });
});
