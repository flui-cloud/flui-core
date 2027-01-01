jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { dim: same, bold: same, green: same, red: same, yellow: same },
  };
});

import { ProfileManager } from './profile-manager';
import {
  readinessLines,
  readinessVerdict,
  workstationConditions,
} from './platform-readiness';

beforeEach(() => {
  jest.spyOn(ProfileManager, 'listProfiles').mockReturnValue(['default']);
});

afterEach(() => jest.restoreAllMocks());

const record = {
  writtenAt: '2026-12-20T10:00:00.000Z',
  recipient: 'age1current',
  path: '/Volumes/usb/flui-recovery.age',
};

describe('workstationConditions', () => {
  it('holds both when the vault key is the one the backup is sealed to and its copy is recorded', () => {
    const [key, copy] = workstationConditions({
      vaultRecipient: 'age1current',
      policy: { id: 'p1', recipient: 'age1current' },
      recovery: record,
    });
    expect(key.ok).toBe(true);
    expect(copy).toMatchObject({ ok: true });
    expect(copy.says).toContain('/Volumes/usb/flui-recovery.age');
  });

  it('asks for a key when the vault has none', () => {
    const [key, copy] = workstationConditions({
      vaultRecipient: null,
      policy: null,
      recovery: null,
    });
    expect(key).toMatchObject({ ok: false, fix: 'flui backup platform setup' });
    expect(copy.ok).toBe(false);
  });

  it('notices a backup sealed to a key this vault does not hold', () => {
    const [key] = workstationConditions({
      vaultRecipient: 'age1current',
      policy: { id: 'p1', recipient: 'age1other' },
      recovery: record,
    });
    expect(key).toMatchObject({
      ok: false,
      fix: 'flui backup platform setup',
    });
  });

  it('asks for a new recovery copy when none is recorded or it holds an older key', () => {
    const missing = workstationConditions({
      vaultRecipient: 'age1current',
      policy: null,
      recovery: null,
    })[1];
    expect(missing).toMatchObject({
      ok: false,
      fix: 'flui backup platform setup',
    });
    const stale = workstationConditions({
      vaultRecipient: 'age1current',
      policy: null,
      recovery: { ...record, recipient: 'age1old' },
    })[1];
    expect(stale).toMatchObject({
      ok: false,
      fix: 'flui backup platform init --out /Volumes/usb/flui-recovery.age --force',
    });
  });
});

describe('readiness verdict', () => {
  const ok = { id: 'a', ok: true, says: 'fine' };
  const broken = { id: 'b', ok: false, says: 'broken', fix: 'flui fix' };

  it('is unknown when only the workstation answered and nothing failed', () => {
    expect(readinessVerdict([ok], false)).toBeNull();
    expect(readinessVerdict([ok], true)).toBe(true);
    expect(readinessVerdict([ok, broken], false)).toBe(false);
  });

  it('prints the fix under each condition that fails', () => {
    const text = readinessLines([ok, broken], true).join('\n');
    expect(text).toContain('broken');
    expect(text).toContain('flui fix');
  });

  it('asks for both the vault and its recovery copy to open the storage', () => {
    const at = (kept: string | null, storage?: string) =>
      workstationConditions({
        vaultRecipient: 'age1me',
        policy: null,
        recovery: {
          writtenAt: '2027-01-01T00:00:00Z',
          recipient: 'age1me',
          path: '/r',
          ...(storage ? { storage } : {}),
        },
        storage: { now: 'f2', kept },
      }).find((c) => c.id === 'storage-access')?.ok;
    expect(at('f2', 'f2')).toBe(true);
    expect(at('f2')).toBe(false);
    expect(at('f1', 'f2')).toBe(false);
  });
});
