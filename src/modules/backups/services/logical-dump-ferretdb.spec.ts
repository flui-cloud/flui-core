import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { runLoad } from '../testing/load-run';
import { contentsNote } from '../utils/backup-contents.util';
import {
  LoadedBeforeError,
  UnusableBackupError,
} from './continuous-backup-engine.interface';
import { notLoadedError, whyNotLoaded } from './logical-dump-load.util';
import { dumpContentsFrom, notLoaded } from './logical-dump-postgres.util';
import {
  DumpFamily,
  FERRETDB,
  dumpObjectKey,
  dumpScript,
  familyOf,
} from './logical-dump.util';
import { fetchScript, loadFetches, loadScript } from './logical-load.util';

/**
 * The real scripts, against a stand-in for `psql` that keeps the names of the
 * databases in `holds`, the setting of the unfinished load in `mark`, and what
 * that load was to make in `names`.
 */
const PSQL = String.raw`#!/usr/bin/env bash
case " $* " in
  *" -f /dev/fd/3 "*)
    sql="$(cat /dev/fd/3)"
    case "$sql" in *"CREATE ROLE"*) [ ! -e "$STAND/no-roles" ] || exit 3; cat > "$STAND/users"; exit ;; esac
    [ ! -s "$STAND/busy" ] || { sed -i.bak 1d "$STAND/busy"; echo "canceling statement due to lock timeout" >&2; exit 3; }
    [ ! -s "$STAND/gone" ] || { sed -i.bak 1d "$STAND/gone"; echo 'relation "documentdb_data.documents_7" does not exist' >&2; exit 3; }
    cat "$STAND/told"; [ ! -e "$STAND/breaks" ] || { echo "a secret name" >&2; exit 3; }; exit ;;
  *" -f - "*)
    sql="$(cat | tr '\0' '@')"
    case "$sql" in
      *"$(cat "$STAND/unheard" 2> /dev/null || echo nothing)"*) echo 'too many clients' >&2; exit 2 ;;
      *"CREATE TABLE public.flui_load"*) case "$sql" in *"DROP TABLE"*) echo x >> "$STAND/table-dropped" ;; esac; echo public.flui_load > "$STAND/table"; echo yes > "$STAND/mark"; printf '%s\n' "$sql" > "$STAND/names"; exit ;;
      *"documentdb_api.drop_collection"*) echo x >> "$STAND/one-by-one"
        if [ -e "$STAND/strange-by-then" ]; then mv "$STAND/strange-by-then" "$STAND/strange"; else echo x >> "$STAND/dropped"; : > "$STAND/holds"; fi; exit ;;
      *"greatest(n, 0)"*) cat "$STAND/more" 2> /dev/null || echo 0; exit ;;
    esac
    echo shop >> "$STAND/holds"; printf '%s\n' "$sql" > "$STAND/loaded"
    [ ! -e "$STAND/answers" ] || { cat "$STAND/answers" >&2; exit 3; }; exit ;;
  *" -c "*) ;;
  *)
    case "$(cat)" in
      *"FROM pg_database d WHERE datallowconn"*) cat "$STAND/databases" 2> /dev/null || true ;;
      *"SELECT count(*)"*) cat "$STAND/tables-$PGDATABASE" 2> /dev/null || echo 0 ;;
      *) [ ! -e "$STAND/no-users" ] || exit 2; echo '{"flui": 1, "roles": []}' ;;
    esac
    exit ;;
esac
for last; do :; done
case "$last" in
  *"$(cat "$STAND/unheard" 2> /dev/null || echo nothing)"*) echo 'too many clients' >&2; exit 2 ;;
esac
case "$last" in
  *extversion*) cat "$STAND/version" ;;
  *pg_blocking_pids*) echo 0 ;;
  *"pg_database_size"*) cat "$STAND/bytes" ;;
  *to_regclass*) cat "$STAND/table" 2> /dev/null || true ;;
  *"RESET flui.unfinished"*) rm "$STAND/mark" "$STAND/table"
    case "$last" in *" SET flui.loaded = "*) printf '%s\n' "$last" | sed "s/.*flui.loaded = '\\([^']*\\)'.*/\\1/" > "$STAND/loaded-ref" ;; esac ;;
  *"current_setting('flui.loaded'"*) cat "$STAND/loaded-ref" 2> /dev/null || true ;;
  *"current_setting('flui.unfinished'"*) cat "$STAND/mark" 2> /dev/null || true ;;
  *list_databases*) cat "$STAND/holds" 2> /dev/null || true ;;
  *"NOT EXISTS (SELECT 1 FROM public.flui_load"*) cat "$STAND/strange" 2> /dev/null || true ;;
  *documentdb_api_catalog.collections*) cat "$STAND/there" 2> /dev/null || true ;;
esac
`;
const RCLONE = String.raw`#!/usr/bin/env bash
at="$STAND/$(printf '%s' "$2" | sed 's|.*/||')"
case "$1" in
  rcat) cat > "$at" ;;
  lsf) [ ! -e "$at" ] || echo there ;;
  cat) cat "$at" ;;
  size) echo '{"count":1,"bytes":4}' ;;
esac
`;
const DUMP = 'dump.pgdump';
const TOLD = [
  `SELECT set_config('flui.db', 'shop', false), set_config('flui.into', '{"insert" : "orders"}', false);`,
  `BEGIN; SELECT documentdb_api.create_collection_view('shop', '{"create":"orders"}');`,
  'COMMIT;',
  'BSONHEX0a',
  'BSONHEX0b',
  '',
].join('\n');

describe('a backup of the PostgreSQL behind FerretDB', () => {
  let stand: string;
  const put = (name: string, text: string | Buffer) =>
    writeFileSync(join(stand, name), text);
  const read = (name: string) =>
    existsSync(join(stand, name))
      ? readFileSync(join(stand, name), 'utf8')
      : null;
  const envOf = () => ({
    PATH: `${join(stand, 'bin')}:${process.env.PATH}`,
    STAND: stand,
    FLUI_DB_HOST: 'db',
    FLUI_DB_PORT: '5432',
    POSTGRES_PASSWORD: 'pw',
    FLUI_REMOTE: `flui:b/${DUMP}`,
    FLUI_REMOTE_DATABASE: 'flui:b/database.sql',
  });
  const dump = () =>
    spawnSync(
      'bash',
      [
        '-c',
        dumpScript(FERRETDB)
          .replaceAll('/flui/rclone', join(stand, 'bin/rclone'))
          .replaceAll('sleep 60', 'sleep 0')
          .replaceAll('sleep 5;', 'sleep 0.2;'),
      ],
      { encoding: 'utf8', env: envOf() },
    );
  const load = (ref = '20261230T010203Z') =>
    runLoad(FERRETDB, { ...envOf(), FLUI_DUMP_REF: ref });
  const stored = () => gunzipSync(readFileSync(join(stand, DUMP))).toString();

  beforeEach(() => {
    stand = mkdtempSync(join(tmpdir(), 'flui-ferretdb-'));
    mkdirSync(join(stand, 'bin'));
    for (const [name, body] of Object.entries({
      psql: PSQL,
      rclone: RCLONE,
      pg_isready: '#!/usr/bin/env bash\n',
    })) {
      put(`bin/${name}`, body);
      chmodSync(join(stand, 'bin', name), 0o755);
    }
    put('told', TOLD);
    put('version', '0.107-0\n');
    put('bytes', '100\n');
  });
  afterEach(() => rmSync(stand, { recursive: true, force: true }));

  it('is taken as its documents by its image alone, under the same name', () => {
    const image = 'ghcr.io/flui-cloud/postgres-documentdb:17@sha256:a';
    expect(familyOf(DumpFamily.POSTGRES, image)).toBe(FERRETDB);
    for (const other of ['postgres:17', 'ghcr.io/x/flui-postgres:17', '']) {
      expect(familyOf(DumpFamily.POSTGRES, other)).toBe(DumpFamily.POSTGRES);
    }
    expect(familyOf(DumpFamily.MARIADB, image)).toBe(DumpFamily.MARIADB);
    expect(dumpObjectKey('a', 'l', FERRETDB)).toBe(
      dumpObjectKey('a', 'l', DumpFamily.POSTGRES),
    );
  });

  it('holds what makes its collections, its documents, and how many there are', () => {
    const { status, stdout, stderr } = dump();
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(stored()).toBe(
      `-- flui: documents 1 0.107-0\n${TOLD}-- flui: end 1 2\n`,
    );
    expect(dumpContentsFrom(stdout)).toEqual({
      database: 'postgres',
      tables: 1,
      documents: 2,
      bytes: 100,
    });
    expect(read('database.sql')).toContain('"flui": 1');
  });

  it('goes on above what was ever tried, and says so', () => {
    put('bytes', `${2 * 1024 ** 3}\n`);
    const { status, stdout } = dump();
    const contents = dumpContentsFrom(stdout);
    expect({ status, isLarge: contents.isLarge }).toEqual({
      status: 0,
      isLarge: true,
    });
    expect(contentsNote({ contents })).toMatch(
      /950 MB or 1\.2 million documents.*hours/,
    );
    expect(
      contentsNote({ contents: { ...contents, isLarge: undefined } }),
    ).toBe(null);
  });

  it('names what else the server holds', () => {
    put('databases', 'postgres\nshop\nempty\n');
    put('tables-shop', '3\n');
    put('tables-postgres', '8\n');
    expect(dumpContentsFrom(dump().stdout).leftOut).toEqual(['shop']);
  });

  it('says that its users are not in it when they could not be read', () => {
    put('no-users', '');
    const { status, stdout } = dump();
    const contents = dumpContentsFrom(stdout);
    expect({ status, isWithoutUsers: contents.isWithoutUsers }).toEqual({
      status: 0,
      isWithoutUsers: true,
    });
    expect(contentsNote({ contents })).toMatch(/users .* not in this backup/);
  });

  it('is taken again when a collection of its list is gone before it is held', () => {
    put('gone', 'x\n');
    expect(dump().status).toBe(0);
    expect(stored()).toContain('BSONHEX0b');
  });

  it('is not taken when the server does not say whether it is whole', () => {
    put('unheard', "current_setting('flui.unfinished'");
    expect(dump().status).not.toBe(0);
    expect(read(DUMP)).toBeNull();
  });

  it('gives way to whoever changes a collection, tries again, and says why it did not end', () => {
    put('busy', 'x\nx\n');
    expect(dump().status).toBe(0);
    put('busy', 'x\nx\nx\n');
    const { status, stderr } = dump();
    expect(status).toBe(1);
    expect(stderr).toMatch(/gave way to it 3 times/);
  });

  it('fails without a word of the server when it is not whole', () => {
    put('breaks', '');
    const { status, stderr } = dump();
    expect(status).toBe(1);
    expect(stderr).toMatch(/ended the reading of its documents/);
    expect(stderr).not.toContain('secret');
  });

  it('is not taken of what a load that was killed left there', () => {
    put('mark', 'yes\n');
    const { status, stderr } = dump();
    expect(status).toBe(1);
    expect(stderr).toMatch(
      /did not end.*If this was a rebuild, run it again.*restore it once more and delete this one.*Copy out first/,
    );
    expect(read(DUMP)).toBeNull();
  });

  it('fails on a name it could not bring back', () => {
    put('told', `${TOLD}BEGIN; SELECT 'a\nb';\n`);
    expect(dump().status).toBe(1);
  });

  it('comes back into an empty server, with its users', () => {
    dump();
    const { status, stdout } = load();
    expect(status).toBe(0);
    expect(stdout).toBe('FLUI_LOAD_TABLES=1\nFLUI_LOAD_DONE\n');
    expect(read('loaded')).toContain('COPY flui_documents FROM stdin;');
    expect(read('loaded').match(/^BSONHEX/gm)).toHaveLength(2);
    expect(read('users')).toContain('"flui": 1');
    expect(read('mark')).toBeNull();
    expect(notLoaded(stdout)).toBeFalsy();
  });

  it('says so when its users did not come along', () => {
    dump();
    put('no-roles', '');
    const { status, stdout } = load();
    expect(status).toBe(0);
    expect(notLoaded(stdout)).toMatch(/MongoDB users .* not brought back/);
  });

  const names = (count: number, said: string) =>
    `${count} ${Buffer.from(said).toString('base64')}\n`;

  /** What a load that was killed leaves there. */
  const killed = () => {
    put('holds', 'half\n');
    put('mark', 'yes\n');
    put('table', 'public.flui_load\n');
  };

  const refused = (why: RegExp) => {
    const { status, stdout } = load();
    expect(status).toBe(1);
    expect(stdout).not.toContain('FLUI_LOAD_DONE');
    expect(whyNotLoaded(stdout)).toMatch(why);
  };

  it('is not mixed with what somebody has there', () => {
    dump();
    put('holds', 'theirs\n');
    put('there', names(5, 'shop.orders, shop.a\nb, x.y'));
    refused(
      /already holds 5 collections \(shop\.orders, shop\.a b, x\.y and 2 more\).*Copy out what you need.*try again/,
    );
    expect([read('holds'), read('loaded')]).toEqual(['theirs\n', null]);
  });

  it('is loaded by a client that reads it as it was written', () => {
    for (const script of [dumpScript(FERRETDB), loadScript(FERRETDB, true)]) {
      expect(script).toMatch(/^ *export .*PGCLIENTENCODING=UTF8$/m);
    }
  });

  it.each([
    ['holds', 'list_databases'],
    ['says of an unfinished load', "current_setting('flui.unfinished'"],
  ])(
    'drops nothing when the server does not answer what it %s',
    (_what, unheard) => {
      dump();
      put('holds', 'theirs\n');
      put('unheard', unheard);
      refused(/stopped the load/);
      expect([read('holds'), read('dropped'), read('loaded')]).toEqual([
        'theirs\n',
        null,
        null,
      ]);
    },
  );

  it('is not said to be emptied when that could not be seen', () => {
    dump();
    killed();
    put('unheard', 'SELECT documentdb_api.drop_database');
    refused(/stopped the load/);
    expect([read('mark'), read('loaded')]).toEqual(['yes\n', null]);
  });

  it('is known again once it was loaded whole, and only itself', () => {
    dump();
    expect(load().status).toBe(0);
    put('loaded', 'untouched');
    const { status, stdout } = load();
    expect({ status, stdout }).toEqual({
      status: 0,
      stdout: 'FLUI_LOAD_TABLES=1\nFLUI_LOAD_DONE\n',
    });
    expect([read('loaded'), read('dropped')]).toEqual(['untouched', null]);
    expect(whyNotLoaded(load('20261231T010203Z').stdout)).toMatch(
      /already holds/,
    );
  });

  it('takes away what a load that was killed left there', () => {
    dump();
    killed();
    const { status, stdout } = load();
    expect(status).toBe(0);
    expect(notLoaded(stdout)).toBeFalsy();
    expect([read('holds'), read('mark')]).toEqual(['shop\n', null]);
    expect(read('one-by-one')).toBe('x\n');
  });

  it('stops when somebody made a collection while it was being emptied', () => {
    dump();
    killed();
    put('strange-by-then', names(1, 'shop.theirs'));
    refused(/somebody has made 1 collection \(shop\.theirs\)/);
    expect([read('holds'), read('mark'), read('loaded')]).toEqual([
      'half\n',
      'yes\n',
      null,
    ]);
  });

  it.each<[string, string, RegExp]>([
    [
      'stops halfway',
      'unheard',
      /stopped the load.*at least 51 documents .* may have been removed/,
    ],
    [
      'finds a collection of theirs',
      'strange-by-then',
      /since\. What they made was not changed\..*at least 51 documents .* may have been removed/,
    ],
  ])(
    'does not lose the number of theirs that go when it %s',
    (_what, name, why) => {
      dump();
      killed();
      put('more', '51\n');
      put(
        name,
        name === 'unheard'
          ? 'SELECT documentdb_api.drop_database'
          : names(1, 'shop.theirs'),
      );
      refused(why);
    },
  );

  it('says of a full server which backup it was loaded with', () => {
    dump();
    expect(load().status).toBe(0);
    const { stdout } = load('20261231T010203Z');
    const error = notLoadedError(whyNotLoaded(stdout), stdout);
    expect(error).toBeInstanceOf(LoadedBeforeError);
    expect((error as LoadedBeforeError).engineRef).toBe('20261230T010203Z');
  });

  it.each([
    ['FLUI_LOAD_STOPPED=refused', true],
    ['FLUI_LOAD_INCOMPLETE', true],
    ['FLUI_LOAD_STOPPED=other', false],
    ['FLUI_LOAD_STOPPED=room', false],
    ['FLUI_LOAD_UNREAD', false],
  ])('tells a backup of no use from a bad moment: %s', (logs, isUnusable) => {
    expect(
      notLoadedError(whyNotLoaded(logs), logs) instanceof UnusableBackupError,
    ).toBe(isUnusable);
  });

  it('writes down what it may make before it makes it', () => {
    dump();
    load();
    expect(read('names')).toContain(
      `INSERT INTO public.flui_load VALUES ('shop', ('{"create":"orders"}')::json->>'create', 0);`,
    );
    expect(read('names')).toMatch(/^BEGIN;[^]*COMMIT;\n$/);
  });

  it('says how many documents went that the killed load had not put there', () => {
    dump();
    killed();
    put('more', '51\n');
    const { status, stdout } = load();
    expect(status).toBe(0);
    expect(notLoaded(stdout)).toMatch(
      /^An earlier load .* at least 51 documents written in the database after it were removed/,
    );
  });

  it('adds up what it is told of some collections at a time', () => {
    dump();
    killed();
    put('more', '20\n0\n31\n');
    expect(load().stdout).toContain('FLUI_LOAD_DROPPED=51 earlier\n');
  });

  it('does not speak of an earlier load when it is the first, and fails', () => {
    dump();
    put('more', '1\n');
    put('answers', 'ERROR:  flui_room');
    const why = whyNotLoaded(load().stdout);
    expect(why).toMatch(
      /no room.*\. While the backup was being loaded, at least 1 document .* was removed with it/,
    );
    expect(why).not.toContain('earlier');
  });

  it('does not take a table of somebody else for its own', () => {
    dump();
    put('table', 'public.flui_load\n');
    refused(/already has something named public\.flui_load.*Rename it/);
    expect([read('table'), read('table-dropped'), read('mark')]).toEqual([
      'public.flui_load\n',
      null,
      null,
    ]);
  });

  it('says how to go on when the list of an earlier load is gone', () => {
    dump();
    killed();
    rmSync(join(stand, 'table'));
    refused(/the list of what it had put there.*drop its databases.*try again/);
    expect([read('holds'), read('mark'), read('dropped')]).toEqual([
      'half\n',
      'yes\n',
      null,
    ]);
    put('holds', '');
    expect(load().status).toBe(0);
  });

  it('drops nothing where somebody made a collection after a load was killed', () => {
    dump();
    killed();
    put('strange', names(1, 'shop.theirs'));
    refused(
      /somebody has made 1 collection \(shop\.theirs\) in it since.*This load changed nothing of theirs.*drop these collections.*try again.*not backed up/,
    );
    expect([
      read('holds'),
      read('mark'),
      read('dropped'),
      read('loaded'),
    ]).toEqual(['half\n', 'yes\n', null, null]);
  });

  it.each(['NOT EXISTS (SELECT 1 FROM public.flui_load', 'greatest(n, 0)'])(
    'drops nothing when it could not tell what is of somebody else: %s',
    (unheard) => {
      dump();
      killed();
      put('unheard', unheard);
      refused(/stopped the load/);
      expect([read('mark'), read('dropped')]).toEqual(['yes\n', null]);
    },
  );

  it('drops nothing of somebody else when it fails, and stays unfinished', () => {
    dump();
    put('answers', 'ERROR:  flui_refused');
    put('strange', names(1, 'shop.theirs'));
    refused(/did not accept a document/);
    expect([read('holds'), read('mark'), read('dropped')]).toEqual([
      'shop\n',
      'yes\n',
      null,
    ]);
  });

  it.each([
    ['ERROR:  flui_refused', /did not accept a document/],
    ['ERROR:  flui_room', /no room/],
    ['ERROR:  "anna@acme.com"', /stopped the load before its end/],
  ])('leaves the server empty when it fails: %s', (answers, why) => {
    dump();
    put('answers', answers);
    refused(why);
    expect([read('holds'), read('mark')]).toEqual(['', null]);
  });

  it.each(['0.106-0', '0.99-0', ''])(
    'is refused by an older version of the extension, before anything is written (%s)',
    (version) => {
      dump();
      put('version', `${version}\n`);
      refused(
        version
          ? /version 0\.107-0 .*, which is older/
          : /new database has none/,
      );
      expect(read('loaded')).toBeNull();
    },
  );

  it('goes into a later version', () => {
    put('version', '0.106-0\n');
    dump();
    put('version', '0.107-0\n');
    expect(load().status).toBe(0);
  });

  it.each([
    [
      'one of before, which has no names',
      'PGDMP\u0001\u000e',
      /not hold the names/,
    ],
    [
      'one cut short',
      gzipSync(`-- flui: documents 1 0.107-0\n${TOLD}`),
      /damaged/,
    ],
    [
      'one with a line less',
      gzipSync(
        `-- flui: documents 1 0.107-0\n${TOLD.replace('BSONHEX0b\n', '')}-- flui: end 1 2\n`,
      ),
      /damaged/,
    ],
    [
      'one with a NUL, which joins two lines',
      gzipSync(
        `-- flui: documents 1 0.107-0\nSELECT set_config('a.b', 'x\0', false);\nSELECT set_config(E', false); \\! id #');\n-- flui: end 0 0\n`,
      ),
      /damaged/,
    ],
    [
      'one with a NUL in a line it does write',
      gzipSync(
        `-- flui: documents 1 0.107-0\n${TOLD.replace(`'shop', false`, `'sh\0op', false`)}-- flui: end 1 2\n`,
      ),
      /damaged/,
    ],
    [
      'one that has its characters read otherwise',
      gzipSync(
        Buffer.concat([
          Buffer.from(
            `-- flui: documents 1 0.107-0\nSELECT set_config('client_encoding', 'SJIS', false);\nSELECT set_config('a.b', E'`,
          ),
          Buffer.from([0x83, 0x5c]),
          Buffer.from(`', false); \\! id #');\n-- flui: end 0 0\n`),
        ]),
      ),
      /damaged/,
    ],
    ...[
      '-- flui: documents 1 0.107-0 \\! id',
      '-- flui: documents 1 ',
      '-- flui: documents 1 0.107-0\0',
    ].map((line): [string, Buffer, RegExp] => [
      `one that begins otherwise: ${JSON.stringify(line)}`,
      gzipSync(`${line}\n${TOLD}-- flui: end 1 2\n`),
      /./,
    ]),
    [
      'one with something else in it',
      gzipSync(`-- flui: documents 1 0.107-0\n\\! id\n-- flui: end 0 0\n`),
      /damaged/,
    ],
    ...[
      "SELECT set_config('a', 'b', false); \\! id",
      "SELECT set_config('a', 'b\\', false); \\! id '",
      "SELECT set_config('a', E'b\\\\', false); \\! id '",
      'SELECT set_config("a", false); \\! id',
      "SELECT set_config('a.b', namE'\\', false); \\! id #');",
      "SELECT set_config('flui.db', 'a', false), set_config('flui.into', 'b', false); DROP TABLE x;",
      "SELECT set_config('flui.db', 'a', false), set_config('role', 'b', false);",
      "BEGIN; SELECT documentdb_api.create_collection_view('a', 'b'); SELECT 1;",
      "SELECT documentdb_api_internal.create_indexes_non_concurrently('a', 'b'), pg_sleep(1);",
      'COMMIT; SELECT 1;',
    ].map((line): [string, Buffer, RegExp] => [
      `one with a command of the client in a line of its own: ${line}`,
      gzipSync(`-- flui: documents 1 0.107-0\n${line}\n-- flui: end 0 0\n`),
      /damaged/,
    ]),
  ])('is not loaded when it is %s', (_what, held, why) => {
    put('database.sql', '{"flui": 1}\n');
    put(DUMP, held);
    refused(why);
    expect(read('loaded')).toBeNull();
  });

  it('comes back with whatever a name or an index has in it', () => {
    const odd = [
      String.raw`a\\b; \\! c$1`,
      `it''s`,
      String.raw`q\"q`,
      String.raw`t\\tn\\n`,
      '$$x$$',
      '-- c /* d',
      'nameE',
      'è 日本 表',
      '%s %I :x',
    ].map(
      (name) =>
        `BEGIN; SELECT documentdb_api.create_collection_view('o''k', ${name.includes('\\') ? 'E' : ''}'{"create":"${name}"}');\nCOMMIT;\nSELECT documentdb_api_internal.create_indexes_non_concurrently('o''k', E'{"createIndexes":"${name}"}');\nSELECT set_config('flui.db', 'o''k', false), set_config('flui.into', E'{"insert":"${name}"}', false);\nBSONHEX0c\n`,
    );
    put('told', `${TOLD}${odd.join('')}`);
    expect(dump().status).toBe(0);
    expect(load().stdout).toContain('FLUI_LOAD_TABLES=10');
    expect(read('names').match(/VALUES \('o''k', \(E?'/g)).toHaveLength(9);
  });

  it('is not waited for without an end when nobody sends its users', () => {
    expect(loadScript(FERRETDB, true)).toContain('timeout 120');
  });

  it('never writes a double dollar, which the cluster would fold into one', () => {
    for (const script of [
      dumpScript(FERRETDB),
      loadScript(FERRETDB, true),
      fetchScript(loadFetches(FERRETDB, true)),
    ]) {
      expect(script).not.toContain('$$');
    }
  });
});
