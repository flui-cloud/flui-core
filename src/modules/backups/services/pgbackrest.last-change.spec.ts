import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastChangeScript, parseLastChange } from './pgbackrest-config.util';

const target = { pgUser: 'app', pgDb: 'app' } as never;

const TAKEN_UP = 1798650100;

/** What the script says beside a server, and how it ends. */
const ask = (server: {
  commit?: string;
  /** When its checkpointer began. */
  up?: number;
  base?: string;
  fails?: boolean;
}) => {
  const data = mkdtempSync(join(tmpdir(), 'pgdata-'));
  if (server.base) {
    writeFileSync(
      join(data, 'backup_label.old'),
      `START WAL LOCATION: 0/2000028\nSTART TIME: ${server.base}\nSTART TIMELINE: 1\n`,
    );
  }
  const fakes = [
    `gosu() { ${server.fails ? 'return 2' : `echo "${server.commit ?? '-'} ${server.up ?? TAKEN_UP}"`}; }`,
    `stat() { [ -f "$3" ] && echo ${TAKEN_UP}; }`,
    // Only the date of the image reads what Postgres writes.
    `date() { [ "$2" = "2026-12-30 17:01:20 UTC" ] && echo 1798650080; }`,
  ];
  const { stdout, status } = spawnSync(
    'sh',
    ['-c', [...fakes, lastChangeScript(target)].join('\n')],
    { encoding: 'utf8', env: { ...process.env, PGDATA: data } },
  );
  return { status, last: parseLastChange(stdout) };
};

const base = '2026-12-30 17:01:20 UTC';

describe('when the last change of a recovered PostgreSQL was made', () => {
  it('is when the last commit it replayed was', () => {
    expect(ask({ commit: '1798650068500', base }).last).toEqual({
      at: new Date('2026-12-30T17:01:08.500Z'),
      beforeCopy: false,
    });
  });

  it('is before its base copy began when it replayed none', () => {
    expect(ask({ base, up: TAKEN_UP - 1 }).last).toEqual({
      at: new Date('2026-12-30T17:01:20.999Z'),
      beforeCopy: true,
    });
  });

  it.each([
    ['it, or one of its processes, started again', { base, up: TAKEN_UP + 1 }],
    ['the copy left no label', {}],
    ['the label cannot be read', { base: 'x' }],
  ])('is not known when %s', (_what, server) => {
    expect(ask(server)).toEqual({ status: 0, last: null });
  });

  it('is asked again when the server does not answer', () => {
    expect(ask({ base, fails: true })).toEqual({ status: 1, last: null });
  });
});
