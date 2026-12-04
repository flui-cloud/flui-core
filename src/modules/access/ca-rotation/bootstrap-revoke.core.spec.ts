import { execFileSync } from 'node:child_process';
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
import * as yaml from 'js-yaml';
import {
  BOOTSTRAP_REVOKE_PLAN,
  BOOTSTRAP_REVOKE_SCRIPT,
  BOOTSTRAP_REVOKE_SECRET,
  keyBlobs,
  revokeManifest,
  revokeVersion,
} from './bootstrap-revoke.core';

const BOOT =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOOTKEY flui-bootstrap-cluster-a-1';
const CLI_BOOT =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICLIKEY flui-bootstrap-control-master';
const REGISTRY_COPY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOOTKEY';
const OWN = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOWNKEY ops@laptop';

describe('the bootstrap keys to take off', () => {
  it('are named by their material, once each', () => {
    expect(keyBlobs([BOOT, REGISTRY_COPY, ' ', OWN])).toEqual([
      'AAAAC3NzaC1lZDI1NTE5AAAAIBOOTKEY',
      'AAAAC3NzaC1lZDI1NTE5AAAAIOWNKEY',
    ]);
  });

  it('is a plan on every linux node that runs the script from its secret', () => {
    const [secret, plan] = yaml.loadAll(revokeManifest([BOOT])) as Array<{
      kind: string;
      metadata: { name: string };
      stringData?: Record<string, string>;
      spec?: Record<string, unknown>;
    }>;
    expect(secret.kind).toBe('Secret');
    expect(secret.stringData?.bootstrap_keys).toBe(
      'AAAAC3NzaC1lZDI1NTE5AAAAIBOOTKEY\n',
    );
    expect(plan.metadata.name).toBe(BOOTSTRAP_REVOKE_PLAN);
    expect(plan.spec).toMatchObject({
      version: revokeVersion([BOOT]),
      tolerations: [{ operator: 'Exists' }],
      secrets: [
        {
          name: BOOTSTRAP_REVOKE_SECRET,
          path: `/host/run/system-upgrade/secrets/${BOOTSTRAP_REVOKE_SECRET}`,
        },
      ],
    });
  });

  it('versions the plan by the keys it takes off', () => {
    expect(revokeVersion([BOOT])).toBe(revokeVersion([REGISTRY_COPY]));
    expect(revokeVersion([BOOT])).not.toBe(revokeVersion([]));
  });
});

describe('the script on the node', () => {
  let dir: string;
  const path = (...parts: string[]) => join(dir, ...parts);

  const node = (files: Record<string, string>, sshd: string) => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(path(file), content);
    }
    mkdirSync(path('etc/ssh'), { recursive: true });
    writeFileSync(path('etc/ssh/sshd_config'), sshd);
    writeFileSync(path('etc/ssh/trusted_user_ca_keys'), 'ssh-ed25519 CAKEY\n');
  };

  const run = (keys: string[]) => {
    mkdirSync(path('secret'), { recursive: true });
    const blobs = keyBlobs(keys);
    writeFileSync(
      path('secret/bootstrap_keys'),
      blobs.length ? `${blobs.join('\n')}\n` : '',
    );
    const script = BOOTSTRAP_REVOKE_SCRIPT.replaceAll(
      `/run/system-upgrade/secrets/${BOOTSTRAP_REVOKE_SECRET}`,
      path('secret'),
    )
      .replaceAll('/etc/ssh', path('etc/ssh'))
      .replaceAll('/root/', `${path('root')}/`)
      .replaceAll('/home/', `${path('home')}/`);
    writeFileSync(path('revoke.sh'), script);
    return execFileSync('sh', [path('revoke.sh')], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    });
  };

  const trusting = () =>
    `TrustedUserCAKeys ${path('etc/ssh/trusted_user_ca_keys')}\n`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-bootstrap-revoke-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('takes off the cluster key, a copy under another comment and the CLI one, and keeps the rest', () => {
    node(
      {
        'root/.ssh/authorized_keys': `${BOOT}\n${OWN}\n\n${CLI_BOOT}\n`,
        'home/ubuntu/.ssh/authorized_keys': `${REGISTRY_COPY}\n`,
      },
      trusting(),
    );

    expect(run([BOOT])).toContain('removed 3 bootstrap key(s)');
    expect(readFileSync(path('root/.ssh/authorized_keys'), 'utf8')).toBe(
      `${OWN}\n\n`,
    );
    expect(readFileSync(path('home/ubuntu/.ssh/authorized_keys'), 'utf8')).toBe(
      '',
    );
    expect(run([BOOT])).toContain('no bootstrap key on this node');
  });

  it('leaves a node with no bootstrap key alone, trusted or not', () => {
    node({ 'root/.ssh/authorized_keys': `${OWN}\n` }, '');
    expect(run([BOOT])).toContain('no bootstrap key on this node');
    expect(readFileSync(path('root/.ssh/authorized_keys'), 'utf8')).toBe(
      `${OWN}\n`,
    );
  });

  it('keeps the key on a node that does not trust the CA, and fails', () => {
    node({ 'root/.ssh/authorized_keys': `${BOOT}\n` }, 'PermitRootLogin no\n');
    let said = '';
    expect(() => {
      try {
        run([BOOT]);
      } catch (error) {
        said = (error as { stdout: string }).stdout;
        throw error;
      }
    }).toThrow();
    expect(said).toContain("does not trust Flui's CA");
    expect(readFileSync(path('root/.ssh/authorized_keys'), 'utf8')).toBe(
      `${BOOT}\n`,
    );
    expect(existsSync(path('root/.ssh/authorized_keys.flui-new'))).toBe(false);
  });

  it('reads the trust from a drop-in file too', () => {
    node({ 'root/.ssh/authorized_keys': `${BOOT}\n` }, '');
    mkdirSync(path('etc/ssh/sshd_config.d'), { recursive: true });
    writeFileSync(path('etc/ssh/sshd_config.d/flui.conf'), trusting());
    expect(run([])).toContain('removed 1 bootstrap key(s)');
  });
});
