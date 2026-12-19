import { ApplyStopped, ControlPlane } from './control-plane';
import { preflight } from './apply-preflight';
import { applyBackup } from './apply-runner';
import { OpenedBackup } from './opened-backup';

const OWN = '6c0b8a52-7d1e-4f0a-9b8e-3a2d1c4b5e6f';
const OLD = '0b6f1f9e-2f7a-4c53-9a43-8f1d2a0c5e11';

function backup(extra: Partial<OpenedBackup> = {}): OpenedBackup {
  return {
    dir: '/tmp/open',
    sqlPath: '/tmp/open/flui-control-plane.sql',
    masterEnvId: OLD,
    databases: ['fluicloud', 'zitadel'],
    encryptionKey: 'enc',
    sshKeyEncryptionKey: 'ssh',
    zitadelPat: 'pat-of-the-previous-installation',
    zitadelMasterkey: 'mk',
    hasSecureKeys: false,
    hasSshCa: true,
    ...extra,
  };
}

class FakeControlPlane implements ControlPlane {
  calls: string[] = [];
  secrets: Record<string, Record<string, string>> = {
    'flui-secrets': { ENCRYPTION_KEY: 'enc', OIDC_AUDIENCE: 'fresh' },
    'zitadel-secrets': { 'db-admin-password': 'a', 'db-user-password': 'u' },
  };
  authMode = 'oidc';
  state = '0|0|0|0';
  loadOutput = 'ERROR:  current user cannot be dropped';
  retiredCount = '1';
  ready = true;

  async readSecret(name: string) {
    return this.secrets[name] ? { ...this.secrets[name] } : null;
  }
  async readConfig() {
    return this.authMode;
  }
  async psql(database: string, sql: string) {
    if (sql.includes('pg_database')) return 'postgres\nfluicloud\nzitadel';
    if (sql.includes('pg_roles'))
      return 'fluicloud\nzitadel_admin\nzitadel_user';
    if (sql.includes('NOT IN')) return this.state;
    if (sql.startsWith('UPDATE')) {
      this.calls.push('retire');
      return this.retiredCount;
    }
    if (sql.includes('ALTER ROLE')) this.calls.push('role-passwords');
    if (sql.includes('ALLOW_CONNECTIONS false')) this.calls.push('quiesce');
    if (sql.includes('"deletedAt" IS NULL;')) return '1';
    return '';
  }
  async loadDump() {
    this.calls.push('load');
    return this.loadOutput;
  }
  async replicas(deployment: string) {
    return deployment === 'flui-api' || deployment === 'zitadel' ? 1 : null;
  }
  async scale(deployment: string, replicas: number) {
    this.calls.push(`scale ${deployment} ${replicas}`);
  }
  async removePods(deployment: string) {
    this.calls.push(`remove ${deployment}`);
  }
  async waitReady(deployment: string) {
    this.calls.push(`ready ${deployment}`);
    if (deployment === 'flui-api') {
      this.secrets['flui-secrets'].OIDC_AUDIENCE = 'previous';
    }
    return this.ready;
  }
  async restart(deployment: string) {
    this.calls.push(`restart ${deployment}`);
  }
  async patchSecret(name: string, values: Record<string, string>) {
    this.calls.push(`patch ${name} ${Object.keys(values).sort().join(',')}`);
    this.secrets[name] = { ...this.secrets[name], ...values };
  }
  async declareInMasterFile(file: string, values: Record<string, string>) {
    this.calls.push(`declare ${file} ${Object.keys(values).join(',')}`);
  }
  async sleep() {}
}

const progress = { step: () => undefined, done: () => undefined };

describe('preflight', () => {
  it('lets a fresh installation with the same key through', async () => {
    const checked = await preflight(new FakeControlPlane(), backup(), OWN);
    expect(checked.refusal).toBeUndefined();
    expect(checked.needsForce).toBeUndefined();
    expect(checked.authMode).toBe('oidc');
  });

  it('refuses the installation the backup came from', async () => {
    const checked = await preflight(
      new FakeControlPlane(),
      backup({ masterEnvId: OWN }),
      OWN,
    );
    expect(checked.refusal).toMatch(/taken from this installation/);
  });

  it('refuses an installation created with another key', async () => {
    const checked = await preflight(
      new FakeControlPlane(),
      backup({ encryptionKey: 'other' }),
      OWN,
    );
    expect(checked.refusal).toMatch(/another encryption key/);
  });

  it('refuses an identity database without its masterkey', async () => {
    const checked = await preflight(
      new FakeControlPlane(),
      backup({ zitadelMasterkey: undefined }),
      OWN,
    );
    expect(checked.refusal).toMatch(/masterkey/);
  });

  it('asks for --force when the backup was applied before, or the installation has records', async () => {
    const applied = new FakeControlPlane();
    applied.state = '1|1|0|0';
    expect((await preflight(applied, backup(), OWN)).needsForce).toMatch(
      /applied before/,
    );
    const used = new FakeControlPlane();
    used.state = '0|0|1|2';
    expect((await preflight(used, backup(), OWN)).needsForce).toMatch(
      /not fresh/,
    );
  });
});

describe('applyBackup', () => {
  it('stops, loads, retires, puts the keys back, then starts and realigns sign-in', async () => {
    const cp = new FakeControlPlane();
    const result = await applyBackup(
      cp,
      backup(),
      { ownClusterId: OWN, authMode: 'oidc' },
      progress,
    );
    expect(cp.calls).toEqual([
      'scale flui-api 0',
      'remove flui-api',
      'scale zitadel 0',
      'remove zitadel',
      'quiesce',
      'load',
      'role-passwords',
      'retire',
      'patch flui-secrets OIDC_AUDIENCE,SSH_KEY_ENCRYPTION_KEY,ZITADEL_SERVICE_ACCOUNT_PAT',
      'declare 00-secrets.yaml SSH_KEY_ENCRYPTION_KEY',
      'patch zitadel-secrets masterkey',
      'declare 11-zitadel.yaml masterkey',
      'scale zitadel 1',
      'ready zitadel',
      'scale flui-api 1',
      'ready flui-api',
      'restart flui-web',
    ]);
    expect(result.signInRealigned).toBe(true);
    expect(result.ownRowPresent).toBe(true);
    expect(result.expectedLoadErrors).toBe(1);
    expect(cp.secrets['flui-secrets'].ZITADEL_SERVICE_ACCOUNT_PAT).toBe(
      'pat-of-the-previous-installation',
    );
  });

  it('leaves everything stopped when the load reports an error it should not', async () => {
    const cp = new FakeControlPlane();
    cp.loadOutput =
      'ERROR:  database "fluicloud" is being accessed by other users';
    await expect(
      applyBackup(
        cp,
        backup(),
        { ownClusterId: OWN, authMode: 'oidc' },
        progress,
      ),
    ).rejects.toBeInstanceOf(ApplyStopped);
    expect(cp.calls.some((c) => c.startsWith('patch'))).toBe(false);
    expect(cp.calls).not.toContain('scale flui-api 1');
  });

  it('leaves everything stopped when the load brought no record of the previous control cluster', async () => {
    const cp = new FakeControlPlane();
    cp.loadOutput = '';
    cp.retiredCount = '0';
    await expect(
      applyBackup(
        cp,
        backup(),
        { ownClusterId: OWN, authMode: 'oidc' },
        progress,
      ),
    ).rejects.toThrow(`The load left no record of ${OLD}`);
    expect(cp.calls.some((c) => c.startsWith('patch'))).toBe(false);
    expect(cp.calls).not.toContain('scale flui-api 1');
  });

  it('does not touch sign-in on an installation with local accounts', async () => {
    const cp = new FakeControlPlane();
    const result = await applyBackup(
      cp,
      backup(),
      { ownClusterId: OWN, authMode: 'local' },
      progress,
    );
    expect(cp.calls).toContain('patch flui-secrets SSH_KEY_ENCRYPTION_KEY');
    expect(cp.calls).not.toContain('restart flui-web');
    expect(result.signInRealigned).toBeNull();
  });

  it('warns instead of failing when the master file cannot be rewritten', async () => {
    const cp = new FakeControlPlane();
    cp.declareInMasterFile = async () => {
      throw new Error('locked');
    };
    const result = await applyBackup(
      cp,
      backup(),
      { ownClusterId: OWN, authMode: 'oidc' },
      progress,
    );
    expect(result.warnings.join('\n')).toMatch(/00-secrets\.yaml.*locked/);
  });
});
