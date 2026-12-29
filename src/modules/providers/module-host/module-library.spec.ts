import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { compareVersions, ModuleLibrary } from './module-library';
import { ModuleProcess } from './module-process';

const onUnix = process.platform === 'win32' ? describe.skip : describe;

const script = (over: object = {}, before = '') => {
  const descriptor = {
    id: 'sample',
    name: 'Sample',
    version: '1.2.0',
    contract: '0.1',
    ...over,
  };
  return `#!/bin/sh\n${before}\necho '${JSON.stringify(descriptor)}'\n`;
};

onUnix('ModuleLibrary', () => {
  let folder: string;
  let library: ModuleLibrary;

  const pack = async (content: string) => {
    const file = join(folder, 'module.gz');
    const packed = gzipSync(content);
    await writeFile(file, packed);
    return {
      file,
      sha256: createHash('sha256').update(packed).digest('hex'),
    };
  };
  const install = async (content: string) => {
    const { file, sha256 } = await pack(content);
    return library.install(file, sha256);
  };

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'flui-modules-'));
    library = new ModuleLibrary(join(folder, 'own'), join(folder, 'bundled'));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  it('installs a module and finds it', async () => {
    const installed = await install(script());
    expect(installed.path).toBe(
      join(folder, 'own', 'sample', '1.2.0', 'flui-provider-sample'),
    );
    expect((await library.find('sample'))?.descriptor.version).toBe('1.2.0');
    expect(await readdir(join(folder, 'own'))).toEqual(['sample']);
  });

  it('runs nothing when the digest is different', async () => {
    const mark = join(folder, 'it-ran');
    const { file } = await pack(script({}, `touch ${mark}`));
    for (const wrong of ['0'.repeat(64), '', 'zz']) {
      await expect(library.install(file, wrong)).rejects.toThrow(/digest/);
    }
    await expect(readFile(mark)).rejects.toThrow();
    expect(await library.list()).toEqual([]);
  });

  it.each([
    ['another contract', { contract: '9.0' }, /another version of Flui/],
    ['a path as its id', { id: '../../evil' }, /did not describe itself/],
    ['a path as its version', { version: '../1.0.0' }, /did not describe/],
  ])('refuses a module with %s', async (_, over, why) => {
    await expect(install(script(over))).rejects.toThrow(why);
    expect(await library.list()).toEqual([]);
    expect(await readdir(join(folder, 'own'))).toEqual([]);
  });

  it('refuses a file that is not a module', async () => {
    await writeFile(join(folder, 'x'), 'hello');
    const sha256 = createHash('sha256').update('hello').digest('hex');
    await expect(library.install(join(folder, 'x'), sha256)).rejects.toThrow(
      /not a provider module/,
    );
    await expect(install('not a program')).rejects.toThrow(/does not run/);
  });

  it('gives the newest version, or the one asked for', async () => {
    for (const version of ['1.9.0', '1.10.0', '1.2.0']) {
      await install(script({ version }));
    }
    expect((await library.find('sample'))?.descriptor.version).toBe('1.10.0');
    expect((await library.find('sample', '1.2.0'))?.descriptor.version).toBe(
      '1.2.0',
    );
    expect(await library.find('sample', '3.0.0')).toBeUndefined();
  });

  it('falls back to the copy that came with Flui', async () => {
    const home = join(folder, 'bundled', 'sample', '1.3.0');
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, 'descriptor.json'),
      JSON.stringify({
        id: 'sample',
        name: 'Sample',
        version: '1.3.0',
        contract: '0.1',
      }),
    );
    expect((await library.find('sample'))?.path).toContain('bundled');
    await install(script({ version: '1.4.0' }));
    expect((await library.find('sample'))?.path).toContain('own');
  });

  it('keeps a version already installed', async () => {
    const first = await install(script());
    await install(script({ name: 'Changed' }));
    expect((await library.find('sample'))?.descriptor.name).toBe('Sample');
    expect(first.descriptor.name).toBe('Sample');
  });
});

onUnix('ModuleProcess with a module that misbehaves', () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'flui-module-'));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  const hello = async (content: string) => {
    const path = join(folder, 'module');
    await writeFile(path, content, { mode: 0o755 });
    return new ModuleProcess({ provider: 'sample', path })
      .hello()
      .catch((e: { code: string; retryable: boolean }) => e);
  };
  const answers = (line: string) => `#!/bin/sh\nread x\necho '${line}'\ncat\n`;

  it.each(['null', '7', 'hello'])('ends one that says %s', async (line) => {
    expect(await hello(answers(line))).toMatchObject({ code: 'module_ended' });
  });

  it.each([
    ['another provider', { provider: 'other', contract: '0.1' }],
    ['another contract', { provider: 'sample', contract: '9.0' }],
  ])('refuses one that is of %s', async (_, result) => {
    const line = JSON.stringify({ id: '1', result });
    expect(await hello(answers(line))).toMatchObject({
      code: 'module_unusable',
      retryable: false,
    });
  });

  it('does not insist on a file that cannot run', async () => {
    expect(await hello('not a program')).toMatchObject({
      code: 'module_unusable',
      retryable: false,
    });
    expect(
      await new ModuleProcess({
        provider: 'sample',
        path: join(folder, 'none'),
      })
        .hello()
        .catch((e: unknown) => e),
    ).toMatchObject({ code: 'module_unusable', retryable: false });
  });
});

it('compares versions by number', () => {
  expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0);
  expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
});
