import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storageFingerprint } from '../../../../src/modules/backups/utils/storage-access.util';
import { identitiesIn } from '../platform-dump';
import {
  KeptStorageAccess,
  placeOf,
  recoveryText,
  storageInRecovery,
} from './kept-storage-access';

const access = { recipient: 'age1me', fingerprint: 'f1', sealed: 'c2VhbGVk' };
const place = {
  endpoint: 'https://s3.eu-central-1.example.test',
  region: 'eu-central-1',
  bucket: 'flui-backups-abc',
  prefix: 'flui/c1',
  forcePathStyle: true,
  accessKey: 'a',
  secretKey: 's',
};

describe('what opens the storage of the platform backup', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-storage-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('stays beside the key of the vault', () => {
    const kept = new KeptStorageAccess('p', dir);
    expect(kept.read()).toBeNull();
    kept.keep(access);
    expect(new KeptStorageAccess('p', dir).read()).toEqual(access);
  });

  it('travels in the recovery copy without getting in the way of the keys', () => {
    const text = recoveryText(['AGE-SECRET-KEY-1', 'AGE-SECRET-KEY-2'], access);
    expect(identitiesIn(text)).toEqual([
      'AGE-SECRET-KEY-1',
      'AGE-SECRET-KEY-2',
    ]);
    expect(storageInRecovery(text)).toEqual(access);
  });

  it('is absent from a copy written before it was kept', () => {
    expect(storageInRecovery('AGE-SECRET-KEY-1\n')).toBeNull();
    expect(storageInRecovery(recoveryText(['AGE-SECRET-KEY-1'], null))).toBe(
      null,
    );
  });

  it('is used only for the very bucket it opens', () => {
    const asked = { bucket: place.bucket, endpoint: place.endpoint };
    expect(placeOf([place], asked)).toBe(place);
    expect(
      placeOf([place], {
        ...asked,
        endpoint: 's3.eu-central-1.example.test/',
      }),
    ).toBe(place);
    expect(placeOf([place], { ...asked, bucket: 'other' })).toBeUndefined();
    expect(
      placeOf([place], { ...asked, endpoint: 'https://s3.evil.test' }),
    ).toBeUndefined();
  });

  it('is known to be old once the key or the bucket changes', () => {
    const before = storageFingerprint([place]);
    expect(storageFingerprint([{ ...place }])).toBe(before);
    expect(storageFingerprint([{ ...place, accessKey: 'b' }])).not.toBe(before);
    expect(storageFingerprint([{ ...place, secretKey: 'b' }])).not.toBe(before);
    expect(storageFingerprint([{ ...place, region: 'b' }])).not.toBe(before);
    expect(storageFingerprint([{ ...place, bucket: 'b' }])).not.toBe(before);
  });
});
