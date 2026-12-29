import { execFile } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { CONTRACT_VERSION, Descriptor } from './contract.generated';
import { moduleSurroundings } from './module-process';

const run = promisify(execFile);
const unzip = promisify(gunzip);

const MAX_MODULE_BYTES = 200 * 1024 * 1024;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;
const DESCRIPTOR_FILE = 'descriptor.json';

export interface InstalledModule {
  descriptor: Descriptor;
  path: string;
}

export class ModulePackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModulePackageError';
  }
}

const executable = (provider: string) =>
  `flui-provider-${provider}${process.platform === 'win32' ? '.exe' : ''}`;

/**
 * The provider modules on this machine. Each version has a folder of its own,
 * because Windows does not let a running file be replaced.
 */
export class ModuleLibrary {
  /** `own` takes installed modules; `bundled` came with Flui and is only read. */
  constructor(
    private readonly own: string,
    private readonly bundled?: string,
    private readonly runAs: { uid?: number; gid?: number } = {},
  ) {}

  /**
   * Installs a compressed module. Nothing in it runs before its digest matches
   * the one a person or a signed index gave.
   */
  async install(file: string, sha256: string): Promise<InstalledModule> {
    const packed = await readFile(file);
    const digest = createHash('sha256').update(packed).digest();
    const expected = Buffer.from(sha256.trim().toLowerCase(), 'hex');
    if (
      expected.length !== digest.length ||
      !timingSafeEqual(expected, digest)
    ) {
      throw new ModulePackageError(
        'The file is not the one expected: its SHA-256 digest is different.',
      );
    }
    const content = await unzip(packed, {
      maxOutputLength: MAX_MODULE_BYTES,
    }).catch(() => {
      throw new ModulePackageError('The file is not a provider module.');
    });

    const draft = join(this.own, `.new-${randomUUID()}`);
    await mkdir(draft, { recursive: true, mode: 0o755 });
    try {
      const candidate = join(draft, executable('new'));
      await writeFile(candidate, content, { mode: 0o755 });
      await chmod(candidate, 0o755);
      const descriptor = await this.describe(candidate);
      await rename(candidate, join(draft, executable(descriptor.id)));
      await writeFile(
        join(draft, DESCRIPTOR_FILE),
        JSON.stringify(descriptor),
        { mode: 0o644 },
      );
      const home = join(this.own, descriptor.id, descriptor.version);
      const existing = await this.read(home);
      if (existing) return existing;
      await mkdir(join(this.own, descriptor.id), { recursive: true });
      await rename(draft, home);
      return { descriptor, path: join(home, executable(descriptor.id)) };
    } finally {
      await rm(draft, { recursive: true, force: true });
    }
  }

  /** Every usable module, newest first within a provider. */
  async list(): Promise<InstalledModule[]> {
    const folders = [this.own, this.bundled].filter((f): f is string => !!f);
    const found = new Map<string, InstalledModule>();
    for (const folder of folders) {
      for (const provider of await subfolders(folder)) {
        for (const version of await subfolders(join(folder, provider))) {
          const module = await this.read(join(folder, provider, version));
          const key = `${provider}@${version}`;
          if (module && !found.has(key)) found.set(key, module);
        }
      }
    }
    return [...found.values()].sort(
      (a, b) =>
        a.descriptor.id.localeCompare(b.descriptor.id) ||
        compareVersions(b.descriptor.version, a.descriptor.version),
    );
  }

  /** The module to use: the version asked for, or the newest one. */
  async find(
    provider: string,
    version?: string,
  ): Promise<InstalledModule | undefined> {
    return (await this.list()).find(
      ({ descriptor }) =>
        descriptor.id === provider &&
        (!version || descriptor.version === version),
    );
  }

  private async describe(path: string): Promise<Descriptor> {
    let stdout: string;
    try {
      ({ stdout } = await run(path, ['describe'], {
        ...moduleSurroundings(this.runAs),
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
      }));
    } catch {
      throw new ModulePackageError(
        'The module does not run on this computer. Check that it is the one for this system.',
      );
    }
    return usable(parse(stdout));
  }

  private async read(home: string): Promise<InstalledModule | undefined> {
    const text = await readFile(join(home, DESCRIPTOR_FILE), 'utf8').catch(
      () => undefined,
    );
    if (text === undefined) return undefined;
    try {
      const descriptor = usable(parse(text));
      return { descriptor, path: join(home, executable(descriptor.id)) };
    } catch {
      return undefined;
    }
  }
}

function parse(text: string): Descriptor {
  try {
    return JSON.parse(text) as Descriptor;
  } catch {
    throw new ModulePackageError('The module did not describe itself.');
  }
}

function usable(descriptor: Descriptor): Descriptor {
  if (
    !PROVIDER_ID.test(descriptor?.id ?? '') ||
    !VERSION.test(descriptor?.version ?? '')
  ) {
    throw new ModulePackageError('The module did not describe itself.');
  }
  if (descriptor.contract !== CONTRACT_VERSION) {
    throw new ModulePackageError(
      `${descriptor.name} ${descriptor.version} needs another version of Flui.`,
    );
  }
  return descriptor;
}

export function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((v) => v.split('.').map(Number));
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2] || 0;
}

async function subfolders(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    () => [],
  );
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name);
}
