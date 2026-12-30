import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CopyJob,
  copyEnv,
  copyFiles,
  factsIn,
  lookScript,
  toldOfRoles,
  whyNotCopied,
  whyRefused,
} from './copy-scripts.core';
import type { DumpFamily } from '../../../backups/services/logical-dump.util';
import { familyOf } from '../step-scripts.core';

const JOB: CopyJob = {
  id: 'c0py',
  into: {
    host: 'postgres-svc',
    port: 5432,
    user: 'shop',
    database: 'shop',
    password: "o'pw",
  },
  mostBytes: 1024,
};
const POSTGRES_FAMILY = familyOf('postgres');
const FAMILIES = [POSTGRES_FAMILY, familyOf('mariadb')];

describe('the job that copies a database', () => {
  it.each(FAMILIES.map((f) => [f.name, f] as const))(
    'is a script %s can run, and only writes to the copy',
    (_name, family) => {
      const { copy, quiet } = copyFiles(family, JOB);
      for (const script of [copy, String(quiet), lookScript(family)]) {
        execFileSync('bash', ['-n'], { input: script });
      }
      expect(copy).not.toContain(JOB.into.password);
      expect(lookScript(family)).not.toMatch(/FLUI_TO_|dump -h|pg_restore -h/);
    },
  );

  it('reads PostgreSQL in sessions that cannot write and do not queue for a table', () => {
    const { copy } = copyFiles(POSTGRES_FAMILY, JOB);
    expect(copy).toContain('default_transaction_read_only=on');
    expect(copy).toContain('lock_timeout=10s');
    expect(copy.indexOf('export PGOPTIONS')).toBeLessThan(
      copy.indexOf('ask "'),
    );
  });

  it('gives neither client a command of its own to run from what the source sends', () => {
    const [postgres, mariadb] = FAMILIES.map((f) =>
      String(copyFiles(f, JOB).copy),
    );
    expect(postgres).toContain('make_database tell "$FLUI_TO_DB"');
    expect(postgres).not.toMatch(/-f -(\s|$)/m);
    expect(mariadb).toContain('| tell --binary-mode --local-infile=0');
  });

  it('keeps a password out of what the job shows of itself', () => {
    const own = { database: 'zitadel', role: 'zi"t', password: "it's" };
    const env = copyEnv({ ...JOB, own }, { host: 'db', port: 5432 });
    expect(JSON.stringify(env)).not.toMatch(/o'pw|it's/);
    expect(env).toMatchObject({
      FLUI_DB_HOST: 'db',
      FLUI_TO_HOST: 'postgres-svc',
      FLUI_OWN_DATABASE: 'zitadel',
    });
    expect(copyFiles(POSTGRES_FAMILY, { ...JOB, own })['to.role']).toBe(
      `ALTER ROLE "zi""t" PASSWORD 'it''s';\n`,
    );
  });
});

describe('what it says', () => {
  it('is read back, and nothing when it is not there', () => {
    const log = [
      'NOTICE: something',
      'FLUI_COPY_DATABASE=shop',
      'FLUI_COPY_TABLES=12',
      'FLUI_COPY_BYTES=4096',
      'FLUI_COPY_LEFT_OUT=old, test',
      'FLUI_COPY_MAJOR=17',
    ].join('\n');
    expect(factsIn(log)).toEqual({
      database: 'shop',
      own: false,
      tables: 12,
      bytes: 4096,
      major: '17',
      leftOut: ['old', 'test'],
    });
    expect(factsIn('psql: error')).toBeNull();
    expect(whyRefused(log)).toBeNull();
  });

  it.each([
    ['FLUI_COPY_REFUSED=room', 'no room'],
    ['FLUI_COPY_REFUSED=version 17 16', 'version 17 and the copy version 16'],
    ['FLUI_COPY_REFUSED=extension vector', 'uses vector'],
    ['FLUI_COPY_REFUSED=logins', 'logins of other database servers'],
    ['FLUI_COPY_REFUSED=uneven', 'not InnoDB'],
    ['FLUI_COPY_REFUSED=roles read', 'may not read who they are'],
    ['FLUI_COPY_REFUSED=roles make', 'could not be made'],
    ['FLUI_COPY_REFUSED=rows app.t, app.u', 'app.t, app.u. Give each owner'],
    ['FLUI_COPY_REFUSED=owners 41', '41 roles own tables'],
    ['FLUI_COPY_ROWS_OF=shop', 'What "shop" owns could not go in'],
    [
      'FLUI_COPY_ROWS_OF=shop\nERROR: could not extend file "base/1": No space left',
      'no room',
    ],
    [
      'FLUI_COPY_GAVE_WAY=yes\npg_dump: error: connection to server',
      'gave way',
    ],
    ['ERROR: could not extend file "base/1": No space left', 'no room'],
    ['ERROR: canceling statement due to lock timeout', 'was being changed'],
    ['pg_dump: error: server closed the connection', 'stopped answering'],
    [
      'pg_dump: detail: Error message from server: could not receive data from server: Connection timed out',
      'stopped answering',
    ],
    [
      'psql: error: could not translate host name "db" to address: Name or service not known',
      'stopped answering',
    ],
  ])('is told in plain words: %s', (log, words) => {
    expect(whyNotCopied(log, 'It ended with 1.')).toContain(words);
  });

  it.each(FAMILIES.map((f) => [f.name, f] as const))(
    'gives way in %s to whatever waits for a table it reads',
    (name, family) => {
      const { copy } = copyFiles(family, JOB);
      expect(copy).toContain('give_way &');
      expect(copy).toContain(
        name === 'postgres'
          ? 'pg_blocking_pids'
          : "LIKE 'Waiting for % metadata lock'",
      );
    },
  );

  /** The watcher as it is in the job, with a client that answers what it is told and no waiting. */
  const watching = (family: DumpFamily, answers: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'flui-watch-'));
    const copy = String(copyFiles(family, JOB).copy);
    const watcher = copy.slice(
      copy.indexOf('give_way() {'),
      copy.indexOf('\n}', copy.indexOf('give_way() {')) + 2,
    );
    const script = [
      'set -euo pipefail',
      `cd ${dir}; READER=${dir}/reader; WITHIN=""; PGAPPNAME=copy; SERVER=first`,
      '/bin/sleep 20 & echo $! > "$READER"',
      `sleep() { [ "$(cat asked 2> /dev/null | wc -l)" -lt 12 ]; }`,
      `ask() { echo "$1" >> asked; ${answers}; }`,
      watcher,
      'give_way',
      'echo "asked $(cat asked | wc -l)"',
      'if kill -0 "$(cat "$READER")" 2> /dev/null; then echo reads on; kill "$(cat "$READER")"; fi',
    ].join('\n');
    const ran = spawnSync('bash', ['-c', script], { timeout: 15_000 });
    const asked = readFileSync(join(dir, 'asked'), 'utf8');
    rmSync(dir, { recursive: true });
    return { said: String(ran.stdout), asked };
  };

  it.each(FAMILIES.map((f) => [f.name, f] as const))(
    'gives way in %s when it could not see for a while who waits for it',
    (_name, family) => {
      const blind = watching(family, 'return 1');
      expect(blind.said).toContain('FLUI_COPY_GAVE_WAY=unseen');
      expect(blind.said).not.toContain('reads on');
      expect(blind.asked.trim().split('\n')).toHaveLength(3);
      expect(whyNotCopied(blind.said, 'It ended with 1.')).toContain(
        'could no longer see',
      );

      const now = `[ $(( $(cat asked | wc -l) % 3 )) -eq 0 ] \&\& echo 0`;
      expect(watching(family, now).said).toContain('reads on');
      expect(watching(family, 'echo 1').said).toContain('GAVE_WAY=yes');
    },
  );

  it('stops reading when another server answers, which would see nobody wait', () => {
    const moved = watching(POSTGRES_FAMILY, 'echo -1');
    expect(moved.said).not.toMatch(/reads on|GAVE_WAY/);
    expect(moved.asked).toContain("= 'first' THEN");
    expect(moved.asked.trim().split('\n')).toHaveLength(1);
  });

  it('asks without a limit of time where `timeout` wants it said another way', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flui-timeout-'));
    const within = String(copyFiles(familyOf('postgres'), JOB).copy)
      .split('\n')
      .find((l) => l.includes('WITHIN=$('));
    const limit = (timeout: string) => {
      writeFileSync(join(dir, 'timeout'), `#!/bin/sh\n${timeout}\n`, {
        mode: 0o755,
      });
      const { stdout, status } = spawnSync(
        'bash',
        ['-c', `set -euo pipefail\n${within}\necho "[$WITHIN]"`],
        { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } },
      );
      return [status, String(stdout).trim()];
    };
    expect(limit('shift; exec "$@"')).toEqual([0, '[timeout 10]']);
    expect(limit('exec "$@"')).toEqual([0, '[]']);
    rmSync(dir, { recursive: true });
  });

  it('sees on MariaDB who waits from another database too', () => {
    const { asked } = watching(familyOf('mariadb'), 'echo 0');
    expect(asked).toContain('metadata lock');
    expect(asked).not.toContain('DATABASE()');
  });

  it('does not start on MariaDB when it could not see who waits for it', () => {
    expect(lookScript(familyOf('mariadb'))).toContain('refuse unseen');
    expect(whyRefused('FLUI_COPY_REFUSED=unseen')).toContain('PROCESS');
  });

  it('prints only what is known to have nothing of the data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flui-quiet-'));
    const { quiet } = copyFiles(POSTGRES_FAMILY, JOB);
    writeFileSync(
      join(dir, 'copy'),
      `echo FLUI_COPY_TABLES=2
echo 'ERROR: duplicate key: Key (email)=(ada@acme.com) exists' >&2
echo 'CONTEXT: COPY users, line 5: "7 ada@acme.com' >&2
echo 'pg_restore: error: COPY failed: ERROR:  role "ada" does not exist' >&2
echo 'pg_restore: error: could not execute query: ERROR:  role "reader" does not exist' >&2
echo 'ERROR: could not extend file for ada@acme.com: No space left on device' >&2
printf 'ERROR: role "x\\nFLUI_COPY_REFUSED=logins" is not there\\n' >&2
exit 3`,
    );
    const ran = spawnSync('bash', ['-c', String(quiet).replace('/flui', dir)]);
    rmSync(dir, { recursive: true });
    const said = String(ran.stdout) + String(ran.stderr);
    expect(said).not.toContain('ada');
    expect(ran.status).toBe(3);
    expect(whyRefused(said)).toBeNull();
    expect(factsIn(`FLUI_COPY_DATABASE=x\n${said}`)?.tables).toBe(2);
    expect(whyNotCopied(said, 'It ended with 3.')).toContain('no room');
    const other = said.replaceAll(
      /could not extend|No space left on device/g,
      '',
    );
    expect(whyNotCopied(other, 'It ended with 3.')).toContain('role "reader"');
  });

  it('loses nothing the copy says among the many lines a client writes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flui-quiet-'));
    const { quiet } = copyFiles(POSTGRES_FAMILY, JOB);
    writeFileSync(
      join(dir, 'copy'),
      `for N in $(seq 1 300); do echo "WARNING:  skipping \"pg_table_$N\" --- only superuser can analyze it" >&2; done
sleep 0.5
echo FLUI_COPY_ROLES=lost
printf 'ERROR: %s' "$(seq -s x 1 5000)" >&2
echo FLUI_COPY_DONE=yes`,
    );
    const ran = spawnSync('bash', ['-c', String(quiet).replace('/flui', dir)]);
    rmSync(dir, { recursive: true });
    expect(String(ran.stdout)).toBe(
      'FLUI_COPY_ROLES=lost\nFLUI_COPY_DONE=yes\n',
    );
  });

  it('tells which roles have no password, in one line however many they are', () => {
    const names = Array.from({ length: 11 }, (_, i) => `"r${i}"`);
    const told = (list: string[]) =>
      toldOfRoles(`FLUI_COPY_NO_PASSWORD=${list.join(', ')}`);
    expect(told(names.slice(0, 2))).toContain('set one for "r0", "r1" before');
    expect(told(names)).toContain('"r7" and 3 more before');
    expect(toldOfRoles('FLUI_COPY_ROLES=lost')).toContain('were not copied');
    const all = toldOfRoles(
      'FLUI_COPY_VIEWS=public.v\nFLUI_COPY_SETTINGS=app.key\nFLUI_COPY_RENAMED=shop_original\nFLUI_COPY_NO_PASSWORD="r0"',
    );
    for (const name of ['public.v', 'app.key', '"shop_original"', '"r0"']) {
      expect(all).toContain(name);
    }
    expect(toldOfRoles('FLUI_COPY_CLOSED="jobs@%"')).toMatch(
      /Nobody can sign in as .*: "jobs@%"\. .* unlock it\.$/,
    );
    expect(toldOfRoles('FLUI_COPY_DONE=yes')).toBe('');
  });

  it('never repeats what was in the data', () => {
    const log = 'ERROR: duplicate key: Key (email)=(ada@acme.com) exists';
    expect(whyNotCopied(log, 'It ended with 1.')).toBe('It ended with 1.');
  });
});
