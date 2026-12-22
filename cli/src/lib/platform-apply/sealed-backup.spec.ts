import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  KeyBundleManifest,
  PLATFORM_IDENTITIES_VAR,
  checkDumpOpens,
  openedFromBundle,
  platformIdentities,
} from './sealed-backup';

jest.mock('../prompts', () => ({ promptMaskedInput: jest.fn() }));

const OLD = '0b6f1f9e-2f7a-4c53-9a43-8f1d2a0c5e11';

function sealedDump(sql: string, dek: Buffer): Buffer {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
  const body = Buffer.concat([
    cipher.update(gzipSync(Buffer.from(sql))),
    cipher.final(),
  ]);
  return Buffer.concat([
    Buffer.from('FLUIPB1\0', 'binary'),
    iv,
    body,
    cipher.getAuthTag(),
  ]);
}

function manifest(dek: Buffer): KeyBundleManifest {
  return {
    version: 1,
    createdAt: '2026-12-21T08:00:00Z',
    masterEnvId: OLD,
    dek: dek.toString('hex'),
    encryptionKey: 'enc',
    encryptionKeyFingerprint: 'ab12',
    sshKeyEncryptionKey: null,
    sshCa: { privateKey: 'ca', publicKey: 'ca.pub', source: 'secret' },
    zitadelPat: 'pat',
    clusterSecrets: [
      {
        namespace: 'flui-system',
        name: 'zitadel-secrets',
        data: { masterkey: 'mk' },
      },
    ],
    secureKeys: [{ relPath: 'a.pem', mode: '600', contentBase64: 'eA==' }],
    databases: ['postgres', 'fluicloud', 'zitadel'],
    zitadelCovered: true,
    insecureDefaults: [],
  };
}

describe('sealed platform backup', () => {
  const dek = crypto.randomBytes(32);
  let dir: string;
  let dump: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flui-sealed-'));
    dump = path.join(dir, 'flui-pg.dump.gz.enc');
    fs.writeFileSync(dump, sealedDump('-- the dump', dek));
  });

  afterEach(() => {
    delete process.env[PLATFORM_IDENTITIES_VAR];
  });

  it('opens the dump in memory and writes nothing beside the package', async () => {
    const opened = openedFromBundle(manifest(dek), {
      bundle: path.join(dir, 'keybundle.age'),
      dump,
    });
    const chunks: Buffer[] = [];
    for await (const chunk of opened.sql()) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('-- the dump');
    expect(fs.readdirSync(dir)).toEqual(['flui-pg.dump.gz.enc']);
    expect(opened).toMatchObject({
      masterEnvId: OLD,
      databases: ['fluicloud', 'zitadel'],
      zitadelMasterkey: 'mk',
      zitadelPat: 'pat',
      sshKeyEncryptionKey: undefined,
      sshCa: { privateKey: 'ca', publicKey: 'ca.pub' },
    });
    expect(opened.plaintextDir).toBeUndefined();
    expect(opened.secureKeys).toHaveLength(1);
  });

  it('refuses a dump the bundle key does not open', () => {
    expect(() =>
      checkDumpOpens(manifest(crypto.randomBytes(32)), dump),
    ).toThrow(/did not decrypt/);
    expect(checkDumpOpens(manifest(dek), dump)).toBe('-- the dump'.length);
  });

  it('takes the keys handed down by the rebuild before any vault', async () => {
    process.env[PLATFORM_IDENTITIES_VAR] =
      'AGE-SECRET-KEY-1ONE\nAGE-SECRET-KEY-1TWO';
    await expect(
      platformIdentities({ profile: 'no-such-profile' }),
    ).resolves.toEqual(['AGE-SECRET-KEY-1ONE', 'AGE-SECRET-KEY-1TWO']);
  });
});
