jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});

import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ProfileManager } from '../../../lib/profile-manager';
import ProviderModuleInstall from './install';
import ProviderModuleList from './list';

const unix = process.platform === 'win32' ? describe.skip : describe;

const moduleFile = (version: string) =>
  gzipSync(
    `#!/bin/sh\necho '${JSON.stringify({ id: 'acme', name: 'Acme', version, contract: '0.1' })}'\n`,
  );

async function run(Cmd: any, argv: string[]) {
  const lines: string[] = [];
  const config = {
    bin: 'flui',
    runHook: async () => ({ successes: [], failures: [] }),
  };
  const command = new Cmd(argv, config);
  jest.spyOn(command, 'log').mockImplementation((line?: unknown) => {
    lines.push(String(line ?? ''));
  });
  await command.run();
  return lines.join('\n');
}

unix('flui provider module', () => {
  const home = ProfileManager.BASE_DIR;
  let folder: string;

  const install = async (version: string, digest?: string) => {
    const file = join(folder, `acme-${version}.gz`);
    const content = moduleFile(version);
    await writeFile(file, content);
    const own = createHash('sha256').update(content).digest('hex');
    return run(ProviderModuleInstall, [file, '--sha256', digest ?? own]);
  };

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'flui-home-'));
    Object.assign(ProfileManager, { BASE_DIR: folder });
    process.env.FLUI_PROVIDER_MODULES = 'acme';
  });

  afterEach(async () => {
    Object.assign(ProfileManager, { BASE_DIR: home });
    delete process.env.FLUI_PROVIDER_MODULES;
    await rm(folder, { recursive: true, force: true });
  });

  it('installs, and uses the newest version', async () => {
    expect(await run(ProviderModuleList, [])).toMatch(/^No provider modules/);
    expect(await install('0.9.0')).toBe('Acme 0.9.0 is installed.');
    await install('0.10.0');
    expect(JSON.parse(await run(ProviderModuleList, ['--json']))).toEqual([
      { provider: 'acme', name: 'Acme', version: '0.10.0', used: true },
      { provider: 'acme', name: 'Acme', version: '0.9.0', used: false },
    ]);
  });

  it('reads the settings written by hand, and those given on the spot first', async () => {
    delete process.env.FLUI_PROVIDER_MODULES;
    await install('0.9.0');
    const used = async () =>
      JSON.parse(await run(ProviderModuleList, ['--json']))[0].used;
    expect(await used()).toBe(false);
    await writeFile(join(folder, '.env'), 'FLUI_PROVIDER_MODULES="acme"\n');
    expect(await used()).toBe(true);
    process.env.FLUI_PROVIDER_MODULES = 'other';
    expect(await used()).toBe(false);
  });

  it('refuses a file with another digest, and one that is not there', async () => {
    await expect(install('0.9.0', 'ab'.repeat(32))).rejects.toThrow(
      /digest is different/,
    );
    await expect(
      run(ProviderModuleInstall, ['/nowhere.gz', '--sha256', 'ab']),
    ).rejects.toThrow('There is no file at /nowhere.gz.');
    expect(await run(ProviderModuleList, [])).toMatch(/^No provider modules/);
  });
});
