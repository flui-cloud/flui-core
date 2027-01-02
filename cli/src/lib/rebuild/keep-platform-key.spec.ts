import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keepPlatformKey } from './keep-platform-key';
import { SealedPlatformIdentity } from '../vault/sealed-platform-identity';
import { forgetProfileKeys, setProfileKey } from '../vault/session-key';
import { deriveProfileKey } from '../vault/vault-crypto';
import { VaultFile } from '../vault/vault-file';

jest.mock('../platform-apply/sealed-backup', () => ({
  loadAge: async () => ({
    identityToRecipient: async (identity: string) =>
      `age1${identity.slice(-8).toLowerCase()}`,
  }),
}));

const PROFILE = 'rebuilt';
const key = () =>
  `AGE-SECRET-KEY-${randomBytes(24).toString('hex').toUpperCase()}`;
const recipientOf = (identity: string) =>
  `age1${identity.slice(-8).toLowerCase()}`;

describe('keepPlatformKey', () => {
  let home: string;
  let vault: SealedPlatformIdentity;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'flui-keep-'));
    const profileDir = join(home, 'profiles', PROFILE);
    mkdirSync(profileDir, { recursive: true });
    const master = new VaultFile(home).init(randomBytes(12).toString('hex'));
    setProfileKey(PROFILE, deriveProfileKey(master, PROFILE));
    vault = new SealedPlatformIdentity(PROFILE, profileDir, home);
  });

  afterEach(() => {
    forgetProfileKeys();
    rmSync(home, { recursive: true, force: true });
  });

  it('seals the current key and the ones it replaced into the new vault, current first', async () => {
    const current = key();
    const older = key();
    await expect(
      keepPlatformKey(vault, [current, older, ''], {
        path: '/keys/recovery.age',
      }),
    ).resolves.toBe('kept');
    expect(vault.recipient()).toBe(recipientOf(current));
    expect(vault.identities()).toEqual([current, older]);
    expect(vault.recoveryCopy()).toMatchObject({
      path: '/keys/recovery.age',
      recipient: recipientOf(current),
    });
  });

  it('knows the copy the lost installation’s profile wrote, unless it holds another key', async () => {
    const current = key();
    const copy = {
      path: '/keys/recovery.age',
      writtenAt: '2027-01-01T22:00:00.000Z',
      storage: 'of-the-storage',
    };
    await keepPlatformKey(vault, [current], { ...copy, recipient: 'age1old' });
    expect(vault.recoveryCopy()).toBeNull();

    const recipient = recipientOf(current);
    await keepPlatformKey(vault, [current], { ...copy, recipient });
    expect(vault.recoveryCopy()).toEqual({ ...copy, recipient });
  });

  it('leaves a vault that already holds the key as it is', async () => {
    const current = key();
    await keepPlatformKey(vault, [current]);
    await expect(keepPlatformKey(vault, [current])).resolves.toBe('already');
    expect(vault.identities()).toEqual([current]);
  });

  it('does nothing without keys', async () => {
    await expect(keepPlatformKey(vault, ['', ' '])).resolves.toBe('none');
    expect(vault.exists()).toBe(false);
  });
});
