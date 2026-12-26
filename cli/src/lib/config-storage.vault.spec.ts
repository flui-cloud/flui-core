import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { ConfigStorage } from './config-storage';
import { deriveMasterKey, deriveProfileKey, seal } from './vault/vault-crypto';
import {
  VaultLockedError,
  forgetProfileKeys,
  setProfileKey,
} from './vault/session-key';
import { VaultFile } from './vault/vault-file';
import { ProfileManager } from './profile-manager';

const PROFILE = 'a-profile';
const MASTER = deriveMasterKey('a passphrase', Buffer.alloc(16, 1));
const SCALEWAY = { accessKey: 'SCWACCESSKEY', secretKey: 'scw-secret-value' };

describe('ConfigStorage under the vault', () => {
  let home: string;
  let profileDir: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'flui-cs-'));
    profileDir = join(home, 'profiles', PROFILE);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    jest.spyOn(ProfileManager, 'getProfileDir').mockReturnValue(profileDir);
    jest.spyOn(ProfileManager, 'getActiveProfile').mockReturnValue(PROFILE);
  });

  afterEach(() => {
    forgetProfileKeys();
    jest.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  /** A profile exactly as releases before the vault wrote it. */
  function seedLegacyProfile(): Buffer {
    const legacyKey = randomBytes(32);
    writeFileSync(join(profileDir, '.key'), legacyKey, { mode: 0o600 });
    writeFileSync(
      join(profileDir, 'config.json'),
      JSON.stringify({
        tokens: {
          hetzner: {
            encrypted: seal(legacyKey as never, 'hcloud-real-token'),
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        },
        // Stored as JSON: a compound credential is an object, not a string.
        credentials: {
          scaleway: seal(legacyKey as never, JSON.stringify(SCALEWAY)),
        },
        apiKey: seal(legacyKey as never, 'flui-api-key'),
        preferences: { email: 'owner@example.com' },
        metadata: { version: '1.0.0', createdAt: '', updatedAt: '' },
      }),
      { mode: 0o600 },
    );
    return legacyKey;
  }

  /**
   * The case a live machine produced: `vault unlock` opened the vault but left
   * one profile unmigrated, and from then on every read of it failed as
   * "unable to authenticate data" — a message that reads as corruption.
   *
   * Presence of a key file proves nothing either way: it may be the fossil of a
   * CLI that minted one on demand, or the real key of a profile adoption never
   * reached. So the sealed data decides which key is this profile's.
   */
  describe('choosing between the vault key and a key file', () => {
    it('keeps reading a profile the vault was opened without adopting', () => {
      seedLegacyProfile();
      // The vault is open and offers a key for this profile — the wrong one.
      setProfileKey(PROFILE, deriveProfileKey(MASTER, PROFILE));

      expect(new ConfigStorage(PROFILE).getToken('hetzner')).toBe(
        'hcloud-real-token',
      );
      expect(new ConfigStorage(PROFILE).getApiKeyOrThrow()).toBe(
        'flui-api-key',
      );
    });

    it('uses the vault once the profile has been adopted', () => {
      seedLegacyProfile();
      const vaultKey = deriveProfileKey(MASTER, PROFILE);
      new ConfigStorage(PROFILE).adoptVaultKey(vaultKey);
      setProfileKey(PROFILE, vaultKey);

      expect(existsSync(join(profileDir, '.key'))).toBe(false);
      expect(new ConfigStorage(PROFILE).getToken('hetzner')).toBe(
        'hcloud-real-token',
      );
    });

    /** Neither opens it: that is a real failure and must say so. */
    it('refuses when no candidate opens the data', () => {
      seedLegacyProfile();
      writeFileSync(join(profileDir, '.key'), randomBytes(32), { mode: 0o600 });
      setProfileKey(PROFILE, deriveProfileKey(MASTER, 'a-different-profile'));

      expect(() => new ConfigStorage(PROFILE).getApiKeyOrThrow()).toThrow();
    });
  });

  describe('before work that ends in storing a secret', () => {
    const vaultExists = (yes: boolean) =>
      jest.spyOn(VaultFile.prototype, 'exists').mockReturnValue(yes);

    it('says to create the vault on a computer that never had one', () => {
      vaultExists(false);
      expect(() => new ConfigStorage(PROFILE).assertCanKeepSecrets()).toThrow(
        /flui vault init/,
      );
    });

    it('says to unlock the one that is there', () => {
      vaultExists(true);
      expect(() => new ConfigStorage(PROFILE).assertCanKeepSecrets()).toThrow(
        /flui vault unlock/,
      );
    });

    it('is quiet when the vault is open', () => {
      vaultExists(true);
      setProfileKey(PROFILE, deriveProfileKey(MASTER, PROFILE));
      expect(() =>
        new ConfigStorage(PROFILE).assertCanKeepSecrets(),
      ).not.toThrow();
    });

    it('is quiet for a profile from before the vault', () => {
      vaultExists(false);
      seedLegacyProfile();
      expect(() =>
        new ConfigStorage(PROFILE).assertCanKeepSecrets(),
      ).not.toThrow();
    });
  });

  /**
   * The distinction every caller used to flatten. Both cases yield no key, but
   * only one is fixed by signing in — and told to sign in against a closed
   * vault, an operator mints a second credential beside the one already there.
   */
  describe('asking for the API key when there is none to hand back', () => {
    it('names the vault when the secret is sealed and the vault is closed', () => {
      seedLegacyProfile();
      rmSync(join(profileDir, '.key'));

      expect(() => new ConfigStorage(PROFILE).getApiKeyOrThrow()).toThrow(
        VaultLockedError,
      );
      expect(() => new ConfigStorage(PROFILE).getApiKeyOrThrow()).toThrow(
        /flui vault unlock/,
      );
    });

    it('says to sign in when the profile simply holds no key', () => {
      const legacyKey = seedLegacyProfile();
      const config = JSON.parse(
        readFileSync(join(profileDir, 'config.json'), 'utf8'),
      );
      delete config.apiKey;
      writeFileSync(join(profileDir, 'config.json'), JSON.stringify(config));
      expect(legacyKey).toBeDefined();

      expect(() => new ConfigStorage(PROFILE).getApiKeyOrThrow()).toThrow(
        /flui auth login/,
      );
    });

    it('hands the key over when the profile can be opened', () => {
      seedLegacyProfile();
      expect(new ConfigStorage(PROFILE).getApiKeyOrThrow()).toBe(
        'flui-api-key',
      );
    });
  });

  it('still opens a profile that predates the vault, so an upgrade locks nobody out', () => {
    seedLegacyProfile();
    expect(new ConfigStorage(PROFILE).getToken('hetzner')).toBe(
      'hcloud-real-token',
    );
  });

  it('moves every secret onto the vault key and deletes the old key file', () => {
    seedLegacyProfile();
    const storage = new ConfigStorage(PROFILE);
    expect(storage.hasLegacyKeyFile()).toBe(true);

    const moved = storage.adoptVaultKey(deriveProfileKey(MASTER, PROFILE));

    expect(moved).toBe(3); // token, credential, api key
    expect(existsSync(join(profileDir, '.key'))).toBe(false);
    expect(storage.hasLegacyKeyFile()).toBe(false);
  });

  it('keeps every secret readable after the move', () => {
    seedLegacyProfile();
    new ConfigStorage(PROFILE).adoptVaultKey(deriveProfileKey(MASTER, PROFILE));

    setProfileKey(PROFILE, deriveProfileKey(MASTER, PROFILE));
    const storage = new ConfigStorage(PROFILE);
    expect(storage.getToken('hetzner')).toBe('hcloud-real-token');
    expect(storage.getCredentials('scaleway')).toEqual(SCALEWAY);
    expect(storage.getApiKey()).toBe('flui-api-key');
  });

  it('leaves the old key unable to open the moved records', () => {
    // The point of the exercise: that file sat next to the data it protected.
    const legacyKey = seedLegacyProfile();
    new ConfigStorage(PROFILE).adoptVaultKey(deriveProfileKey(MASTER, PROFILE));

    const moved = JSON.parse(
      readFileSync(join(profileDir, 'config.json'), 'utf-8'),
    );
    expect(() =>
      require('./vault/vault-crypto').open(
        legacyKey,
        moved.tokens.hetzner.encrypted,
      ),
    ).toThrow();
  });

  it('finishes a profile a newer CLI had half moved, keeping what is already sealed', () => {
    seedLegacyProfile();
    const vaultKey = deriveProfileKey(MASTER, PROFILE);
    const file = join(profileDir, 'config.json');
    const config = JSON.parse(readFileSync(file, 'utf-8'));
    config.tokens.hetzner.encrypted = seal(vaultKey, 'hcloud-newer-token');
    writeFileSync(file, JSON.stringify(config));

    const moved = new ConfigStorage(PROFILE).adoptVaultKey(vaultKey);

    expect(moved).toBe(2);
    expect(existsSync(join(profileDir, '.key'))).toBe(false);
    setProfileKey(PROFILE, vaultKey);
    const storage = new ConfigStorage(PROFILE);
    expect(storage.getToken('hetzner')).toBe('hcloud-newer-token');
    expect(storage.getApiKey()).toBe('flui-api-key');
  });

  it('names the value neither key opens and changes nothing', () => {
    seedLegacyProfile();
    const file = join(profileDir, 'config.json');
    const config = JSON.parse(readFileSync(file, 'utf-8'));
    config.apiKey = seal(randomBytes(32) as never, 'from elsewhere');
    writeFileSync(file, JSON.stringify(config));
    const before = readFileSync(file, 'utf-8');

    expect(() =>
      new ConfigStorage(PROFILE).adoptVaultKey(
        deriveProfileKey(MASTER, PROFILE),
      ),
    ).toThrow(/the API key opens with neither the vault nor/);
    expect(readFileSync(file, 'utf-8')).toBe(before);
    expect(existsSync(join(profileDir, '.key'))).toBe(true);
  });

  it('does nothing on a profile that has already moved', () => {
    seedLegacyProfile();
    const storage = new ConfigStorage(PROFILE);
    storage.adoptVaultKey(deriveProfileKey(MASTER, PROFILE));
    expect(storage.adoptVaultKey(deriveProfileKey(MASTER, PROFILE))).toBe(0);
  });

  it('preserves the metadata around a token, not just its value', () => {
    seedLegacyProfile();
    new ConfigStorage(PROFILE).adoptVaultKey(deriveProfileKey(MASTER, PROFILE));

    const moved = JSON.parse(
      readFileSync(join(profileDir, 'config.json'), 'utf-8'),
    );
    expect(moved.tokens.hetzner.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(moved.preferences.email).toBe('owner@example.com');
  });

  it('reads a plaintext preference with the vault locked', () => {
    // Most commands never touch a secret. Demanding a passphrase for a
    // preference teaches operators to type it without thinking.
    seedLegacyProfile();
    new ConfigStorage(PROFILE).adoptVaultKey(deriveProfileKey(MASTER, PROFILE));

    const storage = new ConfigStorage(PROFILE);
    expect(storage.getPreference('email')).toBe('owner@example.com');
  });

  it('says what to do when a secret is asked for and the vault is locked', () => {
    seedLegacyProfile();
    new ConfigStorage(PROFILE).adoptVaultKey(deriveProfileKey(MASTER, PROFILE));

    expect(() => new ConfigStorage(PROFILE).getToken('hetzner')).toThrow(
      VaultLockedError,
    );
    expect(() => new ConfigStorage(PROFILE).getToken('hetzner')).toThrow(
      /flui vault unlock/,
    );
  });

  it('seals a new secret under the vault key when one is available', () => {
    setProfileKey(PROFILE, deriveProfileKey(MASTER, PROFILE));
    const storage = new ConfigStorage(PROFILE);
    storage.saveToken('hetzner', 'a-fresh-token');

    expect(existsSync(join(profileDir, '.key'))).toBe(false);
    expect(
      readFileSync(join(profileDir, 'config.json'), 'utf-8'),
    ).not.toContain('a-fresh-token');
    expect(storage.getToken('hetzner')).toBe('a-fresh-token');
  });
});
