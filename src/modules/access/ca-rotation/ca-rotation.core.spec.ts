import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import {
  CA_TRUST_PLAN,
  CA_TRUST_SCRIPT,
  CA_TRUST_SECRET,
  LONGEST_CERTIFICATE_SECONDS,
  trustFile,
  trustManifest,
  trustProgress,
  trustVersion,
} from './ca-trust.core';
import {
  CaRotationState,
  everyNodeTrusts,
  keysForNewNodes,
  nextPhase,
  normalizePublicKey,
  trustedKeys,
} from './ca-rotation.core';

const OLD =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOldOldOldOldOldOldOldOldOldOldOldOldOld0';
const NEW =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINewNewNewNewNewNewNewNewNewNewNewNewNew0';

describe('the file of trusted CA keys', () => {
  it('holds one key per line, once each', () => {
    expect(trustFile([OLD, `${NEW} flui-ca-cli`, OLD])).toBe(
      `${OLD}\n${NEW} flui-ca-cli\n`,
    );
    expect(trustFile([`${OLD}\n${NEW}`])).toBe(`${OLD}\n${NEW}\n`);
  });

  it('versions the plan by what it trusts', () => {
    expect(trustVersion([OLD, NEW])).toBe(trustVersion([OLD, NEW, OLD]));
    expect(trustVersion([OLD, NEW])).not.toBe(trustVersion([NEW]));
  });

  it('is a plan on every linux node that runs the script from its secret', () => {
    const docs = yaml.loadAll(trustManifest([OLD, NEW])) as Array<
      Record<string, any>
    >;
    const secret = docs.find((d) => d.kind === 'Secret')!;
    const plan = docs.find((d) => d.kind === 'Plan')!;
    expect(secret.metadata.name).toBe(CA_TRUST_SECRET);
    expect(secret.stringData.trusted_user_ca_keys).toBe(`${OLD}\n${NEW}\n`);
    expect(plan.metadata.name).toBe(CA_TRUST_PLAN);
    expect(plan.spec.version).toBe(trustVersion([OLD, NEW]));
    expect(plan.spec.tolerations).toEqual([{ operator: 'Exists' }]);
    expect(plan.spec.upgrade.command).toEqual(['chroot', '/host']);
  });
});

describe('the script on the node', () => {
  let dir: string;
  const run = (sshdConfig: string, keys: string) => {
    mkdirSync(join(dir, 'secret'), { recursive: true });
    mkdirSync(join(dir, 'ssh'), { recursive: true });
    writeFileSync(join(dir, 'secret', 'trusted_user_ca_keys'), keys);
    writeFileSync(join(dir, 'ssh', 'sshd_config'), sshdConfig);
    const script = CA_TRUST_SCRIPT.replaceAll(
      `/run/system-upgrade/secrets/${CA_TRUST_SECRET}`,
      join(dir, 'secret'),
    ).replaceAll('/etc/ssh', join(dir, 'ssh'));
    writeFileSync(join(dir, 'trust.sh'), script);
    return execFileSync('sh', [join(dir, 'trust.sh')], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-ca-trust-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('replaces the trusted keys and adds the sshd line once', () => {
    const out = run('PasswordAuthentication no\n', `${OLD}\n${NEW}\n`);
    expect(out).toContain('trusting 2 key(s)');
    expect(readFileSync(join(dir, 'ssh', 'trusted_user_ca_keys'), 'utf8')).toBe(
      `${OLD}\n${NEW}\n`,
    );
    run(readFileSync(join(dir, 'ssh', 'sshd_config'), 'utf8'), `${NEW}\n`);
    const config = readFileSync(join(dir, 'ssh', 'sshd_config'), 'utf8');
    expect(config.match(/TrustedUserCAKeys/g)).toHaveLength(1);
    expect(readFileSync(join(dir, 'ssh', 'trusted_user_ca_keys'), 'utf8')).toBe(
      `${NEW}\n`,
    );
  });

  it('refuses a node whose sshd trusts another file', () => {
    expect(() =>
      run('TrustedUserCAKeys /etc/ssh/elsewhere\n', `${NEW}\n`),
    ).toThrow();
  });

  it('refuses to write an empty trust', () => {
    expect(() => run('', '')).toThrow();
  });
});

describe('progress on a cluster', () => {
  const version = trustVersion([OLD, NEW]);

  it('reads done, failed and pending from the jobs, and keeps what was seen done', () => {
    expect(
      trustProgress(
        ['n1', 'n2', 'n3', 'n4'],
        [
          { node: 'n1', version, succeeded: true, failed: false },
          { node: 'n2', version, succeeded: false, failed: true },
          { node: 'n3', version: 'ca-older', succeeded: true, failed: false },
        ],
        version,
        ['n4'],
      ),
    ).toEqual({ done: ['n1', 'n4'], pending: ['n3'], failed: ['n2'] });
  });
});

describe('the phases of a rotation', () => {
  const state = (over: Partial<CaRotationState>): CaRotationState => ({
    phase: 'trust-both',
    oldPublicKey: OLD,
    newPublicKey: NEW,
    clusters: {},
    ...over,
  });
  const caught = (keys: string[]) => ({
    version: trustVersion(keys),
    done: ['n1'],
    pending: [],
    failed: [],
  });

  it('trusts both keys until the new one signs, then only the new one', () => {
    expect(trustedKeys(state({}))).toEqual([OLD, NEW]);
    expect(trustedKeys(state({ phase: 'promoted' }))).toEqual([OLD, NEW]);
    expect(trustedKeys(state({ phase: 'trust-new' }))).toEqual([NEW]);
    expect(trustedKeys(state({ phase: 'cancelled' }))).toEqual([OLD]);
    expect(keysForNewNodes(null)).toBeNull();
    expect(keysForNewNodes(state({}))).toEqual([OLD, NEW]);
  });

  it('is ready only once every node of every cluster trusts both', () => {
    const now = new Date();
    expect(nextPhase(state({}), now)).toBe('trust-both');
    expect(
      nextPhase(
        state({
          clusters: {
            c1: caught([OLD, NEW]),
            c2: { ...caught([OLD, NEW]), pending: ['n2'] },
          },
        }),
        now,
      ),
    ).toBe('trust-both');
    expect(
      nextPhase(
        state({
          clusters: {
            c1: { ...caught([OLD, NEW]), unreachable: 'no kubeconfig' },
          },
        }),
        now,
      ),
    ).toBe('trust-both');
    expect(
      nextPhase(state({ clusters: { c1: caught([OLD, NEW]) } }), now),
    ).toBe('ready');
    expect(everyNodeTrusts(state({ clusters: { c1: caught([NEW]) } }))).toBe(
      false,
    );
  });

  it('keeps the old key until every certificate it signed has expired', () => {
    const promotedAt = new Date('2026-12-02T10:00:00Z');
    const promoted = state({
      phase: 'promoted',
      promotedAt: promotedAt.toISOString(),
    });
    const before = new Date(
      promotedAt.getTime() + (LONGEST_CERTIFICATE_SECONDS - 1) * 1000,
    );
    const after = new Date(
      promotedAt.getTime() + LONGEST_CERTIFICATE_SECONDS * 1000,
    );
    expect(nextPhase(promoted, before)).toBe('promoted');
    expect(nextPhase(promoted, after)).toBe('trust-new');
    expect(
      nextPhase(
        state({ phase: 'trust-new', clusters: { c1: caught([NEW]) } }),
        after,
      ),
    ).toBe('done');
  });

  it('takes one OpenSSH public key and drops its comment', () => {
    expect(normalizePublicKey(`  ${NEW} flui-ca-cli \n`)).toBe(NEW);
    expect(normalizePublicKey(`${OLD}\n${NEW}`)).toBeNull();
    expect(
      normalizePublicKey('-----BEGIN OPENSSH PRIVATE KEY-----'),
    ).toBeNull();
  });
});
