import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ProfileManager } from '../profile-manager';

import type { RebuildStepId } from 'src/modules/backups/utils/platform-rebuild.util';

export type { RebuildStepId };

export interface RebuildStepRecord {
  at: string;
  /** Ids, names and paths a later step needs. Never key material. */
  facts?: Record<string, string>;
}

export interface RebuildRecord {
  id: string;
  startedAt: string;
  closedAt?: string;
  steps: Partial<Record<RebuildStepId, RebuildStepRecord>>;
}

/**
 * The record of one rebuild of a lost installation. It crosses profiles (the
 * lost one and the new one), so it lives beside them, not in either. It is a
 * cache: everything in it can be found again in the bucket, the new
 * installation and its operations.
 */
export class RebuildJournal {
  private readonly dir: string;
  private readonly activePath: string;

  constructor(baseDir: string = ProfileManager.BASE_DIR) {
    this.dir = join(baseDir, 'rebuild');
    this.activePath = join(this.dir, 'active');
  }

  active(): RebuildRecord | null {
    if (!existsSync(this.activePath)) return null;
    const id = readFileSync(this.activePath, 'utf-8').trim();
    return this.read(id);
  }

  read(id: string): RebuildRecord | null {
    const path = this.pathOf(id);
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, 'utf-8')) as RebuildRecord;
    } catch {
      return null;
    }
  }

  /** Refuses a second rebuild while one is open. `id` takes over a rebuild begun elsewhere. */
  start(now: Date = new Date(), id?: string): RebuildRecord {
    const open = this.active();
    if (open) {
      throw new Error(
        `A rebuild is already in progress (${open.id}). See it with \`flui env rebuild status\`, or close it with \`flui env rebuild close\`.`,
      );
    }
    const record: RebuildRecord = {
      id:
        id && /^[\w-]+$/.test(id)
          ? id
          : `rb-${now.toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`,
      startedAt: now.toISOString(),
      steps: {},
    };
    this.write(record);
    atomicWrite(this.activePath, `${record.id}\n`);
    return record;
  }

  /**
   * Notes a step on the open record; with `opens`, starts one when none is
   * open. Returns the record written, or null when there was nothing to note
   * it on.
   */
  note(
    step: RebuildStepId,
    facts: Record<string, string> = {},
    opts: { opens?: boolean; now?: Date } = {},
  ): RebuildRecord | null {
    const now = opts.now ?? new Date();
    const record = this.active() ?? (opts.opens ? this.start(now) : null);
    if (!record) return null;
    record.steps[step] = { at: now.toISOString(), facts };
    this.write(record);
    return record;
  }

  close(now: Date = new Date()): RebuildRecord | null {
    const record = this.active();
    if (!record) return null;
    record.closedAt = now.toISOString();
    record.steps.close = { at: record.closedAt };
    this.write(record);
    rmSync(this.activePath, { force: true });
    return record;
  }

  private pathOf(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error(`Not a rebuild id: ${id}`);
    return join(this.dir, `${id}.json`);
  }

  private write(record: RebuildRecord): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    atomicWrite(this.pathOf(record.id), `${JSON.stringify(record, null, 2)}\n`);
  }
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Notes a step without ever failing the command that took it. */
export function noteRebuildStep(
  step: RebuildStepId,
  facts: Record<string, string>,
  opts: { opens?: boolean; after?: RebuildStepId } = {},
): void {
  try {
    const journal = new RebuildJournal();
    if (opts.after && !journal.active()?.steps[opts.after]) return;
    journal.note(step, facts, opts);
  } catch {
    /* the journal is a cache; the command it records already succeeded */
  }
}
