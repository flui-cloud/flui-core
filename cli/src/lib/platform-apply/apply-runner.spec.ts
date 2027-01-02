import { Readable } from 'node:stream';
import { ApplyStopped, ControlPlane } from './control-plane';
import { preflight } from './apply-preflight';
import { applyBackup } from './apply-runner';
import { OpenedBackup } from './opened-backup';

const OWN = '6c0b8a52-7d1e-4f0a-9b8e-3a2d1c4b5e6f';
const OLD = '0b6f1f9e-2f7a-4c53-9a43-8f1d2a0c5e11';

function backup(extra: Partial<OpenedBackup> = {}): OpenedBackup {
  return {
    origin: '/tmp/open',
    sql: () => Readable.from(['-- dump']),
    masterEnvId: OLD,
    databases: ['fluicloud', 'zitadel'],
    encryptionKey: 'enc',
    sshKeyEncryptionKey: 'ssh',
    zitadelPat: 'pat-of-the-previous-installation',
    zitadelMasterkey: 'mk',
    secureKeys: [],
    sshCa: { privateKey: 'ca', publicKey: null },
    ...extra,
  };
}

class FakeControlPlane implements ControlPlane {
  calls: string[] = [];
  platformDestinations = '';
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
  registerFails = false;
  registered = '';
  protectionStays = false;
  unsealed = '0';
  lostCaSql = '';
  async psql(database: string, sql: string) {
    if (sql.startsWith('WITH files')) {
      this.calls.push('seal-key-files');
      return '1';
    }
    if (sql.includes('"sealedPrivateKey" IS NULL;')) return this.unsealed;
    if (sql.startsWith('UPDATE ca_keypairs')) {
      this.calls.push('keep-lost-ca');
      this.lostCaSql = sql;
      return '';
    }
    if (sql.includes('rebuild_installation')) {
      this.calls.push('register-rebuild');
      if (this.registerFails) throw new Error('invalid input value for enum');
      this.registered = sql;
      return 'op-1';
    }
    if (sql.includes('backup_cluster_protections')) {
      this.calls.push('move-protection');
      if (this.protectionStays) throw new Error('no such table');
      return '';
    }
    if (sql.includes('pg_database')) return 'postgres\nfluicloud\nzitadel';
    if (sql.includes('pg_roles'))
      return 'fluicloud\nzitadel_admin\nzitadel_user';
    if (sql.includes('NOT IN')) return this.state;
    if (sql.startsWith('UPDATE backup_jobs')) {
      this.calls.push('close-dump-job');
      return '';
    }
    if (sql.startsWith('UPDATE')) {
      this.calls.push('retire');
      return this.retiredCount;
    }
    if (sql.includes('backup_policy_destinations'))
      return this.platformDestinations;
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
      { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'oidc' },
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
      'register-rebuild',
      'move-protection',
      'restart flui-web',
    ]);
    expect(result.rebuildOperationId).toBe('op-1');
    expect(cp.registered).toContain(`"lostClusterId":"${OLD}"`);
    expect(cp.registered).toContain(`'rebuild_login'`);
    expect(result.signInRealigned).toBe(true);
    expect(result.ownRowPresent).toBe(true);
    expect(result.expectedLoadErrors).toBe(1);
    expect(cp.secrets['flui-secrets'].ZITADEL_SERVICE_ACCOUNT_PAT).toBe(
      'pat-of-the-previous-installation',
    );
  });

  it('goes on, and says so, when the protection cannot be carried over', async () => {
    const cp = new FakeControlPlane();
    cp.protectionStays = true;
    const result = await applyBackup(
      cp,
      backup(),
      { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'oidc' },
      progress,
    );
    expect(result.signInRealigned).toBe(true);
    expect(result.warnings.join()).toContain('turn them on again');
  });

  it('closes the job that produced the dump as completed, right after retiring the previous control cluster', async () => {
    const cp = new FakeControlPlane();
    await applyBackup(
      cp,
      backup({ createdAt: '2026-12-20T07:45:12.000Z' }),
      { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'oidc' },
      progress,
    );
    expect(cp.calls.indexOf('close-dump-job')).toBe(
      cp.calls.indexOf('retire') + 1,
    );
  });

  it('warns when the restored platform backup can only write at the provider this installation runs on', async () => {
    const cp = new FakeControlPlane();
    cp.platformDestinations = 'p1|scaleway_object_storage|false';
    const result = await applyBackup(
      cp,
      backup(),
      {
        ownClusterId: OWN,
        rebuildId: 'rb-1',
        ownProvider: 'scaleway',
        authMode: 'oidc',
      },
      progress,
    );
    expect(result.warnings.join('\n')).toContain(
      'flui backup policy accept-same-provider p1',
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
        { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'oidc' },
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
        { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'oidc' },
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
      { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'local' },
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
      { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'oidc' },
      progress,
    );
    expect(result.warnings.join('\n')).toMatch(/00-secrets\.yaml.*locked/);
  });

  it('goes on with a warning when the installation cannot record the rebuild', async () => {
    const cp = new FakeControlPlane();
    cp.registerFails = true;
    const result = await applyBackup(
      cp,
      backup(),
      { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'oidc' },
      progress,
    );
    expect(result.rebuildOperationId).toBeNull();
    expect(result.warnings.join(' ')).toMatch(/could not record the rebuild/);
  });

  it('seals the key files of the backup into their records while the API is stopped', async () => {
    const cp = new FakeControlPlane();
    const result = await applyBackup(
      cp,
      backup({
        secureKeys: [
          {
            relPath: 'system/1/private.key',
            mode: '600',
            contentBase64: 'AAEC',
          },
        ],
      }),
      { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'oidc' },
      progress,
    );
    expect(cp.calls.indexOf('seal-key-files')).toBeLessThan(
      cp.calls.indexOf('scale flui-api 1'),
    );
    expect(result.warnings.join(' ')).not.toMatch(/private half/);
  });

  it("keeps the lost installation's SSH CA private key in its record, sealed with the restored key", async () => {
    const cp = new FakeControlPlane();
    await applyBackup(
      cp,
      backup({
        sshKeyEncryptionKey: 'b'.repeat(64),
        sshCa: {
          privateKey: 'ca-private',
          publicKey: 'ssh-ed25519 AAAAlost a@b',
        },
      }),
      { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'oidc' },
      progress,
    );
    expect(cp.calls.indexOf('keep-lost-ca')).toBeLessThan(
      cp.calls.indexOf('scale flui-api 1'),
    );
    expect(cp.lostCaSql).toContain(`= 'ssh-ed25519 AAAAlost'`);
    expect(cp.lostCaSql).toContain('"encryptedPrivateKey" IS NULL');
    expect(cp.lostCaSql).not.toContain('ca-private');
  });

  it('names the SSH keys still without a private half', async () => {
    const cp = new FakeControlPlane();
    cp.unsealed = '2';
    const result = await applyBackup(
      cp,
      backup(),
      { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'oidc' },
      progress,
    );
    expect(cp.calls).not.toContain('seal-key-files');
    expect(result.warnings).toContainEqual(
      expect.stringMatching(/^2 SSH keys have no private half/),
    );
  });

  it('numbers every step out of a total known before the first', async () => {
    const lines: string[] = [];
    await applyBackup(
      new FakeControlPlane(),
      backup(),
      { ownClusterId: OWN, rebuildId: 'rb-1', authMode: 'oidc' },
      { step: (l) => lines.push(l), done: () => undefined },
    );
    expect(lines).toHaveLength(7);
    expect(lines[0]).toBe(
      'Step 1 of 7 · Stopping the API and the identity provider',
    );
    expect(lines.at(-1)).toMatch(/^Step 7 of 7 · Waiting for sign-in/);
  });
});
