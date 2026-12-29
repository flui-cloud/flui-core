import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import {
  copyFile,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { join } from 'node:path';
import { SteppedMethod } from './contract.generated';
import {
  ExpectedPosition,
  OperationRecord,
  OperationStore,
} from './operation-runner';

export interface RecordCipher {
  seal(text: string): string;
  open(sealed: string): string;
}

const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/** Puts a finished draft in place, and says false when something is there. */
export async function putOnce(draft: string, path: string): Promise<boolean> {
  const placed = (put: Promise<void>) =>
    put.then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') return false;
        throw error;
      },
    );
  try {
    return await placed(link(draft, path));
  } catch (error) {
    // Some disks, exFAT among them, have no links.
    if (!NO_LINKS.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return placed(copyFile(draft, path, constants.COPYFILE_EXCL));
  }
}

/** Held for the time of one small write, so one this old was left behind. */
const LOCK_STALE_MS = 10_000;

/**
 * The CLI's journal: one file per operation, in the profile. The CLI makes
 * servers before any database exists, so what it made has to survive the
 * terminal being closed. Parameters carry the first script, which holds
 * secrets, so the whole record is sealed.
 *
 * It does not keep a second driver out by time: a person who closed the
 * terminal and runs the command again must not be told to wait.
 */
export class FileOperationStore implements OperationStore {
  constructor(
    private readonly folder: string,
    private readonly cipher: RecordCipher,
  ) {}

  async load(
    key: string,
    method: SteppedMethod,
  ): Promise<OperationRecord | undefined> {
    return this.read(this.path(key, method));
  }

  async create(record: OperationRecord): Promise<boolean> {
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    const draft = await this.draft(record);
    try {
      return await putOnce(draft, this.path(record.key, record.method));
    } finally {
      await rm(draft, { force: true });
    }
  }

  async replace(
    record: OperationRecord,
    expected: ExpectedPosition,
  ): Promise<boolean> {
    const lock = `${this.path(record.key, record.method)}.lock`;
    await this.take(lock);
    try {
      const current = await this.load(record.key, record.method);
      if (
        current?.step !== expected.step ||
        current.attempt !== expected.attempt
      ) {
        return false;
      }
      await this.write(record);
      return true;
    } finally {
      await rm(lock, { force: true });
    }
  }

  /** Everything this profile started and has not forgotten. */
  async list(): Promise<OperationRecord[]> {
    const names = await readdir(this.folder).catch(() => [] as string[]);
    const records = await Promise.all(
      names
        .filter((name) => name.endsWith('.op'))
        .map((name) => this.read(join(this.folder, name))),
    );
    return records.filter((r): r is OperationRecord => r !== undefined);
  }

  async forget(key: string, method: SteppedMethod): Promise<void> {
    await rm(this.path(key, method), { force: true });
  }

  private path(key: string, method: SteppedMethod): string {
    const name = createHash('sha256').update(`${method}\n${key}`).digest('hex');
    return join(this.folder, `${name.slice(0, 32)}.op`);
  }

  private async read(path: string): Promise<OperationRecord | undefined> {
    let sealed: string;
    try {
      sealed = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    return JSON.parse(this.cipher.open(sealed)) as OperationRecord;
  }

  /** Two terminals on the same operation must not both read, then both write. */
  private async take(lock: string): Promise<void> {
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    for (;;) {
      try {
        await (await open(lock, 'wx', 0o600)).close();
        return;
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        // Windows says EPERM while another run is deleting it.
        if (code !== 'EEXIST' && !(code === 'EPERM' && existsSync(lock))) {
          throw error;
        }
      }
      const held = await stat(lock).catch(() => undefined);
      if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) {
        await rm(lock, { force: true });
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  /** Whole or not at all: a half-written journal would lose a paid server. */
  private async write(record: OperationRecord): Promise<void> {
    await rename(
      await this.draft(record),
      this.path(record.key, record.method),
    );
  }

  private async draft(record: OperationRecord): Promise<string> {
    const draft = `${this.path(record.key, record.method)}.${randomUUID()}.tmp`;
    const file = await open(draft, 'wx', 0o600);
    try {
      await file.writeFile(this.cipher.seal(JSON.stringify(record)));
      await file.sync();
    } finally {
      await file.close();
    }
    return draft;
  }
}
