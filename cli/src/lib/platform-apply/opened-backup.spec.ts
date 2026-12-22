import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  masterEnvIdFromRetireSql,
  parseEnvFile,
  readOpenedBackup,
} from './opened-backup';

const OLD = '0b6f1f9e-2f7a-4c53-9a43-8f1d2a0c5e11';

function folder(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opened-backup-'));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const keys = [
  '# comment',
  'FLUI_RESTORE_ENCRYPTION_KEY=enc-key',
  'SSH_KEY_ENCRYPTION_KEY=ssh-key',
  'ZITADEL_SERVICE_ACCOUNT_PAT=pat=with=equals',
].join('\n');

describe('opened backup', () => {
  it('reads keys, skipping comments and keeping = inside values', () => {
    expect(parseEnvFile(keys)).toEqual({
      FLUI_RESTORE_ENCRYPTION_KEY: 'enc-key',
      SSH_KEY_ENCRYPTION_KEY: 'ssh-key',
      ZITADEL_SERVICE_ACCOUNT_PAT: 'pat=with=equals',
    });
  });

  it('finds the previous cluster in the retire script', () => {
    expect(
      masterEnvIdFromRetireSql(
        `UPDATE infrastructure_clusters\n SET x = 1\n WHERE id = '${OLD}';`,
      ),
    ).toBe(OLD);
  });

  it('takes the manifest, leaves out the server databases and finds the masterkey', () => {
    const dir = folder({
      'flui-control-plane.sql': '-- dump',
      'install-keys.env': keys,
      'restore-manifest.json': JSON.stringify({
        version: 1,
        masterEnvId: OLD,
        createdAt: '2026-12-14T10:00:00Z',
        databases: ['postgres', 'fluicloud', 'zitadel'],
      }),
      'cluster-secrets.json': JSON.stringify([
        {
          namespace: 'flui-system',
          name: 'zitadel-secrets',
          data: { masterkey: 'mk' },
        },
      ]),
      'secure-keys/a.pem': 'x',
    });
    const opened = readOpenedBackup(dir);
    expect(opened).toMatchObject({
      masterEnvId: OLD,
      createdAt: '2026-12-14T10:00:00Z',
      databases: ['fluicloud', 'zitadel'],
      encryptionKey: 'enc-key',
      sshKeyEncryptionKey: 'ssh-key',
      zitadelPat: 'pat=with=equals',
      zitadelMasterkey: 'mk',
      plaintextDir: dir,
      sshCa: undefined,
    });
    expect(opened.secureKeys).toEqual([
      expect.objectContaining({
        relPath: 'a.pem',
        contentBase64: Buffer.from('x').toString('base64'),
      }),
    ]);
  });

  it('falls back to the retire script for a folder opened before the manifest existed', () => {
    const dir = folder({
      'flui-control-plane.sql': '-- dump',
      'install-keys.env': 'FLUI_RESTORE_ENCRYPTION_KEY=k',
      'retire-old-control-row.sql': `UPDATE infrastructure_clusters SET status = 'deleted' WHERE id = '${OLD}';`,
    });
    const opened = readOpenedBackup(dir);
    expect(opened.masterEnvId).toBe(OLD);
    expect(opened.databases).toEqual(['fluicloud', 'zitadel']);
    expect(opened.zitadelMasterkey).toBeUndefined();
  });

  it('refuses a folder that restore did not write', () => {
    const dir = folder({ 'install-keys.env': 'FLUI_RESTORE_ENCRYPTION_KEY=k' });
    expect(() => readOpenedBackup(dir)).toThrow(/flui-control-plane\.sql/);
  });

  it('refuses a cluster id that is not one', () => {
    const dir = folder({
      'flui-control-plane.sql': '-- dump',
      'install-keys.env': 'FLUI_RESTORE_ENCRYPTION_KEY=k',
      'retire-old-control-row.sql': `WHERE id = 'x'' OR 1=1 --';`,
    });
    expect(() => readOpenedBackup(dir)).toThrow(/Could not tell/);
  });
});
