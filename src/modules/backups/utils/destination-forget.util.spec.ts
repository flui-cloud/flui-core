import { EncryptionMode } from '../enums/destination-health.enum';
import {
  DestinationUse,
  encryptedCounts,
  inUseRefusal,
  madeByFluiRefusal,
} from './destination-forget.util';

const use = (
  kind: DestinationUse['kind'],
  name: string,
  cluster: string | null = null,
): DestinationUse => ({ kind, id: name, name, cluster });

describe('why a destination cannot be forgotten', () => {
  it('says nothing when nothing uses it', () => {
    expect(inUseRefusal('shelf', [])).toBeNull();
  });

  it('names what uses it, each in its own words', () => {
    const text = inUseRefusal('shelf', [
      use('schedule', 'nightly', 'prod'),
      use('cluster-protection', 'prod'),
      use('workspace', 'bench'),
      use('restore-running', 'r1', 'prod'),
    ]);
    expect(text).toContain('the backup schedule nightly (cluster prod)');
    expect(text).toContain('the automatic protection of cluster prod');
    expect(text).toContain('the daily backup of Workspace bench');
    expect(text).toContain('a restore running now (cluster prod)');
  });

  it('counts the ones beyond the first five', () => {
    const uses = Array.from({ length: 7 }, (_, i) => use('schedule', `s${i}`));
    expect(inUseRefusal('shelf', uses)).toContain('s4; and 2 more');
  });

  it('points to the full deletion for what Flui made', () => {
    expect(madeByFluiRefusal({ id: 'd1', name: 'shelf' })).toContain(
      'flui backup destination delete d1 --delete-data',
    );
  });
});

it('tells apart who holds the key of the backups', () => {
  expect(
    encryptedCounts([
      { mode: EncryptionMode.FLUI_MANAGED, count: 2 },
      { mode: EncryptionMode.FLUI_MANAGED, count: 1 },
      { mode: EncryptionMode.BYO_PASSPHRASE, count: 4 },
      { mode: EncryptionMode.OPERATOR, count: 5 },
    ]),
  ).toEqual({ fluiKey: 3, ownPassphrase: 4, keyFile: 5 });
});
