import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RebuildJournal } from './rebuild-record';

describe('RebuildJournal', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'flui-rebuild-'));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it('notes nothing without an open rebuild, unless the step opens one', () => {
    const journal = new RebuildJournal(base);
    expect(journal.note('open', { dir: '/x' })).toBeNull();
    const record = journal.note('find', { bucket: 'b' }, { opens: true });
    expect(record?.steps.find?.facts).toEqual({ bucket: 'b' });
    expect(journal.active()?.id).toBe(record?.id);
    expect(statSync(join(base, 'rebuild')).mode & 0o777).toBe(0o700);
  });

  it('keeps one rebuild open at a time, and a closed one readable', () => {
    const journal = new RebuildJournal(base);
    const first = journal.start(new Date('2026-12-20T10:00:00Z'));
    expect(first.id).toMatch(/^rb-20261220-[0-9a-f]{6}$/);
    expect(() => journal.start()).toThrow(/already in progress/);
    journal.note('open', { dir: '/x' });
    const closed = journal.close();
    expect(closed?.closedAt).toBeDefined();
    expect(journal.active()).toBeNull();
    expect(journal.read(first.id)?.steps.open?.facts).toEqual({ dir: '/x' });
  });

  it('refuses an id that is not one of its own', () => {
    expect(() => new RebuildJournal(base).read('../etc/passwd')).toThrow();
  });
});
