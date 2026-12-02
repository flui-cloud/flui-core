jest.mock('@kubernetes/client-node', () => ({}));

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replaceValuesScript } from './manifest-master.service';

const SECRETS = [
  'kind: Secret',
  'type: Opaque',
  'data:',
  '  SSH_CA_PRIVATE_KEY: "b2xk"',
  'stringData:',
  '  DB_PASSWORD: "keep-me"',
  '  FLUI_CA_PUBLIC_KEY: "ssh-ed25519 OLD"',
  '  SSH_CA_PUBLIC_KEY: "ssh-ed25519 OLD"',
  '',
].join('\n');

describe('replacing secret values in a manifest on the master', () => {
  let dir: string;
  const run = (values: Record<string, string>) => {
    const dirs = {
      manifests: join(dir, 'manifests'),
      staging: join(dir, 'staging'),
      lock: join(dir, 'lock'),
    };
    mkdirSync(join(dir, 'flui'), { recursive: true });
    for (const [k, v] of Object.entries(values)) {
      writeFileSync(join(dir, 'flui', k), v);
    }
    const script = replaceValuesScript(
      '00-secrets.yaml',
      Object.keys(values),
      dirs,
    ).replaceAll('/flui/', `${join(dir, 'flui')}/`);
    return execFileSync('sh', ['-c', script], { encoding: 'utf8' });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-values-'));
    mkdirSync(join(dir, 'manifests'));
    writeFileSync(join(dir, 'manifests', '00-secrets.yaml'), SECRETS);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('changes the named lines and nothing else, leaving no copy behind', () => {
    const out = run({
      SSH_CA_PRIVATE_KEY: 'bmV3',
      SSH_CA_PUBLIC_KEY: 'ssh-ed25519 NEW',
      FLUI_CA_PUBLIC_KEY: 'ssh-ed25519 NEW',
    });
    expect(out).toContain('REPLACED SSH_CA_PRIVATE_KEY');
    const after = readFileSync(
      join(dir, 'manifests', '00-secrets.yaml'),
      'utf8',
    );
    expect(after).toBe(
      SECRETS.replace('"b2xk"', '"bmV3"').replaceAll(
        'ssh-ed25519 OLD',
        'ssh-ed25519 NEW',
      ),
    );
    expect(after).toContain('DB_PASSWORD: "keep-me"');
    expect(existsSync(join(dir, 'lock'))).toBe(false);
    expect(
      execFileSync('ls', [join(dir, 'staging')], { encoding: 'utf8' }),
    ).toBe('');
  });

  it('changes nothing when a key is not in the file', () => {
    const out = run({ SSH_CA_PUBLIC_KEY: 'ssh-ed25519 NEW', NOT_THERE: 'x' });
    expect(out).toContain('MISSING NOT_THERE');
    expect(
      readFileSync(join(dir, 'manifests', '00-secrets.yaml'), 'utf8'),
    ).toBe(SECRETS);
  });
});
