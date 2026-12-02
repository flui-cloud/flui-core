import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  catchUpPromotion,
  forgetCa,
  leftoverCa,
  promoteNextCa,
} from './sealed-ca';

describe('swapping the CA in a profile during a rotation', () => {
  let profile: string;
  const write = (path: string, content: string) => {
    mkdirSync(join(profile, path, '..'), { recursive: true });
    writeFileSync(join(profile, path), content);
  };
  const read = (path: string) => readFileSync(join(profile, path), 'utf8');

  beforeEach(() => {
    profile = mkdtempSync(join(tmpdir(), 'flui-profile-'));
    write('ca/ca_key.sealed', 'old-sealed');
    write('ca/ca_key.pub', 'old-pub');
    write('ca/next/ca_key.sealed', 'new-sealed');
    write('ca/next/ca_key.pub', 'new-pub');
  });
  afterEach(() => rmSync(profile, { recursive: true, force: true }));

  it('puts the new pair in use and keeps the old one aside, sealed', () => {
    promoteNextCa(profile);
    expect(read('ca/ca_key.sealed')).toBe('new-sealed');
    expect(read('ca/ca_key.pub')).toBe('new-pub');
    expect(read('ca/previous/ca_key.sealed')).toBe('old-sealed');
    expect(read('ca/previous/ca_key.pub')).toBe('old-pub');
    expect(existsSync(join(profile, 'ca/next'))).toBe(false);
  });

  it('refuses when no new pair is waiting, and leaves the CA in use alone', () => {
    rmSync(join(profile, 'ca/next'), { recursive: true });
    expect(() => promoteNextCa(profile)).toThrow('No new CA');
    expect(read('ca/ca_key.sealed')).toBe('old-sealed');
  });

  it('forgets the old pair once the rotation is over', () => {
    promoteNextCa(profile);
    forgetCa('previous', profile);
    expect(existsSync(join(profile, 'ca/previous'))).toBe(false);
    expect(read('ca/ca_key.sealed')).toBe('new-sealed');
  });

  it('after a rotation, names the pair the next run forgets, and nothing once it is gone', () => {
    expect(leftoverCa('cancelled', profile)).toBe('next');
    promoteNextCa(profile);
    expect(leftoverCa('promoted', profile)).toBeNull();
    expect(leftoverCa('done', profile)).toBe('previous');
    forgetCa('previous', profile);
    expect(leftoverCa('done', profile)).toBeNull();
  });

  it('finishes the switch here when the run that handed the key over stopped before it', () => {
    write('ca/next/ca_key.pub', 'ssh-ed25519 AAAAnew flui-ca-cli\n');
    const handedOver = 'ssh-ed25519 AAAAnew';
    expect(catchUpPromotion('ready', handedOver, profile)).toBe(false);
    expect(catchUpPromotion('promoted', 'ssh-ed25519 AAAAother', profile)).toBe(
      false,
    );
    expect(catchUpPromotion('promoted', handedOver, profile)).toBe(true);
    expect(read('ca/ca_key.sealed')).toBe('new-sealed');
    expect(read('ca/previous/ca_key.sealed')).toBe('old-sealed');
    expect(catchUpPromotion('done', handedOver, profile)).toBe(false);
  });
});
