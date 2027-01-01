jest.mock('@kubernetes/client-node', () => ({}));

import { spawnSync } from 'node:child_process';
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
  ManifestMasterService,
  restoreScript,
} from './manifest-master.service';
import { removeScript } from './manifest-master.scripts';
import { sha256 } from '../utils/manifest-eligibility.util';

/**
 * Putting a refresh back is what saves an installation whose database did not
 * come back, so the script runs for real against a directory shaped like the
 * master's.
 */
describe('restoring the files a refresh wrote', () => {
  let root: string;
  let dirs: { manifests: string; backups: string; lock: string };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'flui-restore-'));
    dirs = {
      manifests: join(root, 'manifests'),
      backups: join(root, 'backups'),
      lock: join(root, 'lock'),
    };
    mkdirSync(dirs.manifests);
    mkdirSync(join(dirs.backups, 'plan1'), { recursive: true });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (names: string[]) =>
    spawnSync('sh', ['-c', restoreScript('plan1', names, dirs)], {
      encoding: 'utf8',
    });

  it('brings back a replaced file and removes an added one', () => {
    writeFileSync(join(dirs.manifests, '02-postgres.yaml'), 'new');
    writeFileSync(join(dirs.backups, 'plan1', '02-postgres.yaml'), 'old');
    writeFileSync(join(dirs.manifests, '01b-platform-priority.yaml'), 'added');

    const result = run(['02-postgres.yaml', '01b-platform-priority.yaml']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('RESTORED 02-postgres.yaml');
    expect(result.stdout).toContain('REMOVED 01b-platform-priority.yaml');
    expect(readFileSync(join(dirs.manifests, '02-postgres.yaml'), 'utf8')).toBe(
      'old',
    );
    expect(existsSync(join(dirs.manifests, '01b-platform-priority.yaml'))).toBe(
      false,
    );
    expect(existsSync(dirs.lock)).toBe(false);
  });

  it('touches nothing while another refresh holds the lock', () => {
    writeFileSync(join(dirs.manifests, '02-postgres.yaml'), 'new');
    writeFileSync(join(dirs.backups, 'plan1', '02-postgres.yaml'), 'old');
    mkdirSync(dirs.lock);

    const result = run(['02-postgres.yaml']);

    expect(result.stdout).toContain('LOCKED');
    expect(readFileSync(join(dirs.manifests, '02-postgres.yaml'), 'utf8')).toBe(
      'new',
    );
  });
});

describe('removing the files a release retired', () => {
  let root: string;
  let dirs: { manifests: string; backups: string; lock: string };
  const at = (name: string) => join(dirs.manifests, name);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'flui-remove-'));
    dirs = {
      manifests: join(root, 'manifests'),
      backups: join(root, 'backups'),
      lock: join(root, 'lock'),
    };
    mkdirSync(dirs.manifests);
    writeFileSync(at('07-old.yaml'), 'seven');
    writeFileSync(at('08-old.yaml'), 'eight');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (files: Array<[string, string]>) =>
    spawnSync(
      'sh',
      [
        '-c',
        removeScript(
          'plan1',
          files.map(([name, content]) => ({ name, sha: sha256(content) })),
          dirs,
        ),
      ],
      { encoding: 'utf8' },
    );

  it('keeps a copy of each, and does nothing the second time', () => {
    const files: Array<[string, string]> = [
      ['07-old.yaml', 'seven'],
      ['08-old.yaml', 'eight'],
    ];
    const first = run(files);
    expect(first.status).toBe(0);
    expect(existsSync(at('07-old.yaml'))).toBe(false);
    expect(existsSync(at('08-old.yaml'))).toBe(false);
    const copy = join(dirs.backups, 'plan1', '08-old.yaml');
    expect(readFileSync(copy, 'utf8')).toBe('eight');

    expect(run(files).status).toBe(0);
    expect(readFileSync(copy, 'utf8')).toBe('eight');
    expect(existsSync(dirs.lock)).toBe(false);
  });

  it('removes none when one is no longer the file that was planned', () => {
    const result = run([
      ['07-old.yaml', 'seven'],
      ['08-old.yaml', 'something else'],
    ]);
    expect(result.stdout).toContain('CONFLICT 08-old.yaml changed');
    expect(existsSync(at('07-old.yaml'))).toBe(true);
    expect(existsSync(at('08-old.yaml'))).toBe(true);
  });
});

describe('ManifestMasterService.restore', () => {
  it('refuses a file name that could escape the manifest directory', async () => {
    const service = new ManifestMasterService({} as never);
    await expect(
      service.restore('kc', 'master-0', 'plan1', ['../etc/passwd']),
    ).rejects.toThrow('Refusing to restore an unexpected name: ../etc/passwd');
    await expect(
      service.restore('kc', 'master-0', 'x;rm', ['02-postgres.yaml']),
    ).rejects.toThrow('Refusing to restore an unexpected name: x;rm');
  });
});
