import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  baseBackupScript,
  shippedEdgeScript,
} from './mariadb-pitr-scripts.util';
import { ONLY_ERRORS } from './logical-load.util';
import { readerProbeScript } from './mariadb-log-shipping.util';
import { refusalFrom } from './mariadb-restore-refusal.util';

jest.setTimeout(30_000);

const IMAGE = join(__dirname, '../../../../images/mariadb-shipper');
const SHIP = readFileSync(join(IMAGE, 'ship.sh'), 'utf-8');
const RESTORE = join(IMAGE, 'restore.sh');

function fn(name: string): string {
  return new RegExp(String.raw`^${name}\(\) \{\n[\s\S]*?\n\}\n`, 'm').exec(
    SHIP,
  )![0];
}

const FLOOR_FUNCTIONS = [
  'repo_contiguous',
  'repo_plain_size',
  'repo_has_zst',
  'server_size',
  'server_active',
  'complete_in_repo',
  'first_incomplete_log',
  'purge_floor',
  'last_confirmed',
  'drop_plain_duplicates',
];

function ship(
  call: string,
  state: { repo: string[]; server: string[]; oldest?: string; newest?: string },
): string {
  const run = spawnSync(
    'bash',
    [
      '-c',
      [
        'set -uo pipefail',
        `oldest_base_start() { echo ${JSON.stringify(state.oldest ?? '')}; }`,
        `newest_base_start() { echo ${JSON.stringify(state.newest ?? '')}; }`,
        'REMOTE=repo:binlog',
        'exec 3>&1',
        'rc() { echo "$@" >&3; }',
        ...FLOOR_FUNCTIONS.map(fn),
        call,
      ].join('\n'),
    ],
    {
      encoding: 'utf-8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        REPO_LIST: state.repo.join('\n'),
        SERVER_LOGS: state.server.join('\n'),
      },
    },
  );
  expect(run.stderr).toBe('');
  return run.stdout.trim();
}

describe('shipper: what the server may forget', () => {
  const server = [
    'binlog.000005 640',
    'binlog.000006 700',
    'binlog.000007 379',
  ];

  it('counts a compressed log, or a plain one at the server’s size, as held whole', () => {
    expect(
      ship('first_incomplete_log', {
        server,
        repo: ['300;binlog.000005.zst', '700;binlog.000006'],
      }),
    ).toBe('binlog.000007');
  });

  it('stops at a plain log that is only a prefix of the server’s', () => {
    expect(
      ship('first_incomplete_log', {
        server,
        repo: ['300;binlog.000005.zst', '500;binlog.000006'],
      }),
    ).toBe('binlog.000006');
  });

  it('keeps only what the repository does not hold, however old the newest base is', () => {
    expect(
      ship('purge_floor', {
        server,
        oldest: 'binlog.000002',
        newest: 'binlog.000003',
        repo: [
          '1;binlog.000002',
          '1;binlog.000003.zst',
          '1;binlog.000004.zst',
          '1;binlog.000005.zst',
          '700;binlog.000006',
          '100;binlog.000007',
        ],
      }),
    ).toBe('binlog.000007');
  });

  it('falls back to the base’s own start when the repository has a hole', () => {
    expect(
      ship('purge_floor', {
        server,
        oldest: 'binlog.000002',
        newest: 'binlog.000006',
        repo: [
          '1;binlog.000002',
          '1;binlog.000004.zst',
          '1;binlog.000005.zst',
          '700;binlog.000006',
        ],
      }),
    ).toBe('binlog.000002');
  });

  it('purges nothing before a base exists', () => {
    expect(
      ship('purge_floor', {
        server,
        repo: ['300;binlog.000005.zst', '700;binlog.000006'],
      }),
    ).toBe('');
  });

  it('removes a plain copy only once its compressed one is listed', () => {
    expect(
      ship('drop_plain_duplicates', {
        server,
        repo: ['5;binlog.000003', '3;binlog.000003.zst', '5;binlog.000004'],
      }),
    ).toBe('deletefile repo:binlog/binlog.000003');
  });

  it('names the newest shipped log whatever form it is in', () => {
    expect(
      ship('last_confirmed', {
        server,
        repo: ['1;binlog.000009.zst', '1;binlog.000010', '1;binlog.000008'],
      }),
    ).toBe('binlog.000010');
    expect(
      ship('last_confirmed', {
        server,
        repo: ['1;binlog.000009', '1;binlog.000011.zst'],
      }),
    ).toBe('binlog.000011');
  });
});

/**
 * `restore.sh` end to end against stand-ins: rclone over a directory, and a
 * `zstd` that strips a marker, so a log that was not decompressed shows up in
 * what was replayed.
 */
function restoreFrom(
  repo: Record<string, string>,
  /** Folders the storage does not list, with what rclone ends with. */
  silent: Record<string, number> = {},
  serverVersion = '12.3.4-MariaDB',
  /** What breaks: a client, by what it says, or either end of the base. */
  breaks: Partial<
    Record<'REPLAY' | 'PASSWORDS' | 'FETCH' | 'OPEN' | 'FREE', string>
  > = {},
): {
  status: number | null;
  output: string;
  replayed: string;
  /** What everything that runs on what was restored had around it. */
  seen: string;
  /** How each client of the database was run. */
  clients: string[];
  options: string;
  /** What the server ran before anybody could ask it anything. */
  first: string;
  ranHere: boolean;
  /** Where the data is laid down. */
  data: string;
  /** Another start on the same volume. */
  again: (env?: Record<string, string>) => {
    status: number | null;
    output: string;
  };
} {
  const root = mkdtempSync(join(tmpdir(), 'maria-restore-'));
  const bin = join(root, 'bin');
  const store = join(root, 's3');
  mkdirSync(bin);
  for (const [key, body] of Object.entries(repo)) {
    const path = join(store, 'bkt/app/', key);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, body);
  }
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  fake(
    'rclone',
    `
map() { local p="$1"; p="\${p#*:}"; echo "$STORE/$p"; }
case "$1" in
  obscure) cat ;;
  lsf)
    shift; rec=""; while [ "\${1#-}" != "$1" ]; do
      case "$1" in --format) shift ;; -R) rec=1 ;; esac; shift; done
    for one in $SILENT; do case "\${1%/}" in *"\${one%=*}") echo binlog.000009; exit "\${one#*=}" ;; esac; done
    dir="$(map "$1")"; [ -d "$dir" ] || exit 3
    if [ -n "$rec" ]; then
      (cd "$dir" && find . -type f | sed 's|^\\./||' | sort | sed 's|^|2026-01-01 00:00:00;|')
    else
      (cd "$dir" && for f in *; do [ -d "$f" ] && echo "$f/" || echo "$f"; done)
    fi ;;
  copyto) cp "$(map "$2")" "$3" ;;
  cat)
    case "$2" in *.mbstream) [ -z "$FETCH" ] || { echo "$FETCH" >&2; exit 1; } ;; esac
    cat "$(map "$2")"; code=$?
    case "$2" in *.mbstream) [ -z "$OPEN" ] || { sleep 0.5; echo "write /dev/stdout: broken pipe" >&2; exit 1; } ;; esac
    exit $code ;;
esac`,
  );
  fake('zstd', `sed 's/^ZSTD://'`);
  fake(
    'mbstream',
    'env >> "$STORE/seen"; [ -z "$LOCK" ] || { touch "$LOCK/ibdata1"; chmod 555 "$LOCK"; }; [ -z "$OPEN" ] || { echo "$OPEN" >&2; exit 1; }; while [ "$1" != "-C" ]; do shift; done; cat > "$2/mariadb_backup_binlog_info"; echo "server_version = $SERVER_VERSION" > "$2/mariadb_backup_info"',
  );
  fake('mariadb-backup', 'env >> "$STORE/seen"');
  fake(
    'mariadbd',
    'env >> "$STORE/seen"; echo "$@" > "$STORE/options"; for a in "$@"; do case "$a" in --init-file=*) cat "${a#*=}" > "$STORE/first" ;; esac; done',
  );
  fake('chown', 'exit 0');
  fake('df', 'echo "Free"; echo "disk 100 100 ${FREE:-9999} 1% /"');
  fake('sleep', '[ "$1" = 60 ] && echo "WAITED" || /bin/sleep "$1"');
  fake('id', 'echo 0');
  fake(
    'setpriv',
    'export RUN_AS="${1#--reuid=}"; while [[ $1 == --* ]]; do shift; done; exec "$@"',
  );
  fake(
    'mariadb-binlog',
    'for a in "$@"; do case "$a" in --*) ;; *) cat "$a" ;; esac; done',
  );
  fake(
    'mariadb',
    `env >> "$STORE/seen"; echo "$*" >> "$STORE/clients"
for a in "$@"; do [ "$a" = "-e" ] && exit 0; done
case " $* " in
  *" --binary-mode "*) cat >> "$STORE/replayed"; echo "a row 'anna@acme.com'"
    [ -z "$REPLAY" ] || { echo "$REPLAY" >&2; exit 1; }
    case " $* " in *" --local-infile=0 "*) ! grep -q "LOAD DATA LOCAL" "$STORE/replayed" ;; esac ;;
  *) [ -z "$PASSWORDS" ] || { cat > /dev/null; echo "$PASSWORDS" >&2; exit 1; }
    tee -a "$STORE/replayed" | sed -n 's/^\\\\!//p' | sh ;;
esac`,
  );
  const data = join(root, 'data');
  mkdirSync(data);
  const env = {
    PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    STORE: store,
    SERVER_VERSION: serverVersion,
    SILENT: Object.entries(silent)
      .map(([folder, code]) => `${folder}=${code}`)
      .join(' '),
    REPLAY: '',
    PASSWORDS: '',
    FETCH: '',
    OPEN: '',
    ...breaks,
    FLUI_MARIADB_RESTORE: '1',
    FLUI_MARIADB_S3_BUCKET: 'bkt',
    FLUI_MARIADB_S3_KEY_SECRET: 'storage-key',
    FLUI_MARIADB_CRYPT_PASSWORD: 'storage-key',
    FLUI_MARIADB_S3_PATH: 'app/',
    FLUI_MARIADB_DATADIR: data,
    FLUI_MARIADB_WORK_DIR: join(root, 'work'),
    FLUI_MARIADB_TARGET_TIME: '2030-01-01 00:00:00',
  };
  const again = (more: Record<string, string> = {}) => {
    const { status, stdout, stderr } = spawnSync('bash', [RESTORE], {
      env: { ...env, ...more },
      encoding: 'utf-8',
    });
    return { status, output: stdout + stderr };
  };
  const run = again();
  const read = (name: string) =>
    existsSync(join(store, name))
      ? readFileSync(join(store, name), 'utf-8')
      : '';
  return {
    ...run,
    data,
    again,
    replayed: read('replayed'),
    seen: read('seen'),
    clients: read('clients').trim().split('\n'),
    options: read('options'),
    first: read('first'),
    ranHere: existsSync(join(store, 'ran-here')),
  };
}

const BASE_INFO = 'binlog.000002\t4\t0-1-1\n';

describe('restore: compressed and legacy repositories', () => {
  it('restores a legacy repository with no compression at all', () => {
    const { status, replayed } = restoreFrom({
      'base/base-a/base.mbstream': BASE_INFO,
      'base/base-a/binlog_info': BASE_INFO,
      'binlog/binlog.000002': 'LOG2\n',
      'binlog/binlog.000003': 'LOG3\n',
    });
    expect(status).toBe(0);
    expect(replayed).toMatch(/^LOG2\nLOG3\n/);
  });

  it('decompresses a compressed base and compressed logs', () => {
    const { status, output, replayed } = restoreFrom({
      'base/base-a/base.mbstream.zst': `ZSTD:${BASE_INFO}`,
      'base/base-a/binlog_info': BASE_INFO,
      'binlog/binlog.000002.zst': 'ZSTD:LOG2\n',
      'binlog/binlog.000003.zst': 'ZSTD:LOG3\n',
    });
    expect(status).toBe(0);
    expect(output).toContain('the base backup is compressed');
    expect(replayed).toMatch(/^LOG2\nLOG3\n/);
    expect(replayed).not.toContain('ZSTD:');
  });

  it('reads a repository that changed format midway, preferring the whole compressed copy', () => {
    const { status, replayed } = restoreFrom({
      'base/base-a/base.mbstream': BASE_INFO,
      'base/base-a/binlog_info': BASE_INFO,
      'binlog/binlog.000002': 'LOG2\n',
      'binlog/binlog.000003': 'PREFIX\n',
      'binlog/binlog.000003.zst': 'ZSTD:LOG3\n',
      'binlog/binlog.000004.zst': 'ZSTD:LOG4\n',
    });
    expect(status).toBe(0);
    expect(replayed).toMatch(/^LOG2\nLOG3\nLOG4\n/);
    expect(replayed).not.toContain('PREFIX');
  });

  it.each([
    ['base.mbstream', BASE_INFO],
    ['base.mbstream.zst', `ZSTD:${BASE_INFO}`],
  ])(
    'replays a log as nothing but SQL, with no key of the storage around it (%s)',
    (base, held) => {
      const { status, replayed, seen, clients, ranHere } = restoreFrom({
        [`base/base-a/${base}`]: held,
        'base/base-a/binlog_info': BASE_INFO,
        'binlog/binlog.000002': '\\! touch "$STORE/ran-here"\nLOG2\n',
      });
      expect(status).toBe(0);
      expect(replayed).toContain('LOG2');
      expect(ranHere).toBe(false);
      // The base opened and prepared, the server, and its clients: two that ask
      // whether it is up, the replay, and the passwords with the end.
      expect(seen.match(/^STORE=/gm)).toHaveLength(7);
      expect(seen).not.toMatch(/storage-key|^RCLONE_|^FLUI_MARIADB_/m);
      // Nor can it read them off the script, which goes on beside it as root.
      expect(seen.match(/^RUN_AS=mysql$/gm)).toHaveLength(1);
      expect(clients).toHaveLength(4);
      for (const how of clients) {
        // A log of statements holds the files that were loaded, so the replay may send them.
        expect(how.includes('--local-infile=0')).toBe(
          !how.includes('--binary-mode'),
        );
      }
    },
  );

  it('replays a file that was loaded by a session that logs statements', () => {
    const { status, replayed } = restoreFrom({
      'base/base-a/base.mbstream': BASE_INFO,
      'base/base-a/binlog_info': BASE_INFO,
      'binlog/binlog.000002': "LOAD DATA LOCAL INFILE '/tmp/SQL_LOAD_MB-1-0'\n",
    });
    expect(status).toBe(0);
    expect(replayed).toContain('LOAD DATA LOCAL');
  });

  it('still refuses a hole, whatever form the logs around it are in', () => {
    const { status, output } = restoreFrom({
      'base/base-a/base.mbstream.zst': `ZSTD:${BASE_INFO}`,
      'base/base-a/binlog_info': BASE_INFO,
      'binlog/binlog.000002.zst': 'ZSTD:LOG2\n',
      'binlog/binlog.000004': 'LOG4\n',
    });
    expect(status).not.toBe(0);
    expect(output).toMatch(/jump from 2 to 4/);
  });
});

describe('restore: what was done to the server after the copy', () => {
  const REPO = {
    'base/base-a/base.mbstream': BASE_INFO,
    'base/base-a/binlog_info': BASE_INFO,
    'binlog/binlog.000002': "CREATE USER 'new'@'%';\n",
  };
  const permissions = /UPDATE mysql\.global_priv[^;]*;/;

  it('can be replayed, users and events too: its permissions are on', () => {
    const { status, options, first, replayed } = restoreFrom(REPO);
    expect(status).toBe(0);
    expect(options).not.toContain('--skip-grant-tables');
    expect(options).toContain('--skip-networking');
    expect(first).toMatch(
      /^CREATE OR REPLACE USER 'flui-restore'@'localhost' IDENTIFIED BY '[^']{20,}';\nGRANT ALL PRIVILEGES ON \*\.\* TO 'flui-restore'@'localhost'/,
    );
    expect(replayed).toMatch(/^CREATE USER 'new'@'%';\n/);
  });

  it('leaves nothing of who replayed it', () => {
    const { replayed } = restoreFrom(REPO);
    expect(replayed.trimEnd()).toMatch(
      /DROP USER 'flui-restore'@'localhost';\nSHUTDOWN;$/,
    );
  });

  it('is not given the collation of the companion', () => {
    expect(restoreFrom(REPO).options).toMatch(
      / --loose-character-set-collations= /,
    );
  });

  it.each([
    ['10.11.20-MariaDB-ubu2204-log', '101120'],
    ['10.6.18-MariaDB', '100618'],
    ['11.2.2-MariaDB', '110202'],
  ])(
    'leaves %s no permission it does not know, or it would take them all away',
    (version, id) => {
      const { status, replayed } = restoreFrom(REPO, {}, version);
      expect(status).toBe(0);
      const update = permissions.exec(replayed)?.[0] ?? '';
      expect(update).toContain('& 549755813887');
      expect(update).toContain(`'$.version_id', ${id}`);
      expect(update).toContain(`'$.version_id') > ${id}`);
      expect(replayed.indexOf(update)).toBeGreaterThan(
        replayed.lastIndexOf('ALTER USER'),
      );
    },
  );

  it.each(['11.3.2-MariaDB', '11.8.3-MariaDB', '12.3.4-MariaDB', 'unknown'])(
    'does not touch the permissions of %s',
    (version) => {
      const { status, replayed } = restoreFrom(REPO, {}, version);
      expect(status).toBe(0);
      expect(replayed).not.toMatch(permissions);
    },
  );
});

/** `server-tls.sh` against a server that has TLS, has none, or does not answer. */
describe('shipper: whether the server has TLS', () => {
  const SCRIPT = join(IMAGE, 'server-tls.sh');
  const root = mkdtempSync(join(tmpdir(), 'maria-tls-'));
  const run = (server: string, name: string) => {
    const bin = mkdtempSync(join(root, 'bin-'));
    writeFileSync(
      join(bin, 'mariadb'),
      `#!/bin/bash
case "$SERVER $*" in
  tls*) echo YES ;;
  none*--skip-ssl-verify-server-cert*) echo DISABLED ;;
  untrusted*--skip-ssl-verify-server-cert*) echo YES ;;
  *) exit 1 ;;
esac
`,
    );
    chmodSync(join(bin, 'mariadb'), 0o755);
    const options = join(root, name);
    const { status, stderr } = spawnSync('bash', [SCRIPT, '127.0.0.1', '1'], {
      env: {
        PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        SERVER: server,
        FLUI_NO_TLS_FILE: options,
      },
      encoding: 'utf-8',
    });
    return {
      status,
      stderr,
      options: existsSync(options) ? readFileSync(options, 'utf-8') : null,
    };
  };

  it('goes without it when the server says it has none, says so each time, and only for its own tools', () => {
    for (const server of ['none', 'none']) {
      const { status, stderr, options } = run(server, 'none.cnf');
      expect(status).toBe(0);
      expect(stderr).toMatch(/has no TLS/);
      expect(options).toBe(
        '[client]\nskip-ssl-verify-server-cert\n\n[mariadb-backup]\nskip-ssl-verify-server-cert\n',
      );
    }
  });

  it.each([
    ['has it', 'tls'],
    ['has it and cannot be trusted', 'untrusted'],
    ['does not answer', 'silent'],
  ])('changes nothing for a server that %s', (_what, server) => {
    expect(run(server, `${server}.cnf`)).toEqual({
      status: 0,
      stderr: '',
      options: null,
    });
  });

  it.each([
    ['the full copy', baseBackupScript('base-a', '127.0.0.1', 3306)],
    ['what was carried off', shippedEdgeScript('127.0.0.1', 3306)],
    ['whether it can be followed', readerProbeScript('127.0.0.1', 3306)],
  ])('is asked before %s, by a companion that can', (_what, script) => {
    expect(script).toContain('flui-server-tls 127.0.0.1 3306');
    expect(script.indexOf('flui-server-tls')).toBeLessThan(
      script.search(/mariadb-backup|mariadb -h|mariadb --host/),
    );
  });

  it('is asked each time its changes begin to be read', () => {
    expect(fn('start_reader')).toMatch(/flui-server-tls "\$HOST" "\$PORT"/);
  });
});

describe('restore: what it says when it fails', () => {
  const REPO = {
    'base/base-a/base.mbstream': BASE_INFO,
    'base/base-a/binlog_info': BASE_INFO,
    'binlog/binlog.000002': 'LOG2\n',
  };
  const broken = (breaks: Parameters<typeof restoreFrom>[3]) =>
    restoreFrom(REPO, {}, undefined, breaks);
  /** As the client writes it: the whole statement first, rows and all. */
  const said = (statement: string, error: string) =>
    `--------------\n${statement}\n--------------\n\n${error}`;

  it('is the error of the change that failed, without the rows it quotes', () => {
    const { status, output, replayed } = broken({
      REPLAY: said(
        "INSERT INTO users VALUES (1,'anna@acme.com')",
        "ERROR 1062 (23000) at line 3: Duplicate entry 'anna@acme.com' for key 'email'",
      ),
    });
    expect(status).toBe(1);
    expect(output).toContain(
      "ERROR 1062 (23000) at line 3: Duplicate entry '...'",
    );
    expect(output).toContain('REFUSED: replaying the binary logs failed');
    expect(output).not.toMatch(/anna|INSERT|----/);
    expect(replayed).not.toContain('SHUTDOWN');
  });

  it('never has a row that a change which worked printed', () => {
    const { status, output } = broken({});
    expect(status).toBe(0);
    expect(output).not.toContain('anna');
  });

  it('still tells a full disk', () => {
    const full =
      'ERROR 1030 (HY000) at line 40: Got error 28 "No space left on device" from storage engine InnoDB';
    const { output } = broken({ REPLAY: said('INSERT INTO t', full) });
    expect(output).toContain(full);
    expect(refusalFrom(output)?.said).toMatch(/no room for the data/);
  });

  it('never has the passwords that could not be given', () => {
    const { status, output } = broken({
      PASSWORDS: said(
        "ALTER USER IF EXISTS 'root'@'localhost' IDENTIFIED BY 'n3w-pass'",
        'ERROR 1290 (HY000) at line 2: The server cannot',
      ),
    });
    expect(status).toBe(1);
    expect(output).toContain('ERROR 1290 (HY000) at line 2');
    expect(output).not.toContain('n3w-pass');
  });

  it('hides what the load of a dump hides', () => {
    const hides = /sed -E .*(?= >&2$)/.exec(ONLY_ERRORS)![0];
    expect(readFileSync(RESTORE, 'utf-8')).toContain(hides);
  });

  it.each([
    ['could not be opened', { OPEN: 'mbstream: damaged' }, 'extracted'],
    ['could not be read', { FETCH: 'i/o timeout' }, 'fetch the base backup'],
  ])('is that the copy %s, and not the other way', (_what, breaks, why) => {
    const { status, output } = broken(breaks);
    expect(status).toBe(1);
    expect(/REFUSED: (.*)/.exec(output)?.[1]).toContain(why);
    expect(output).toContain(Object.values(breaks)[0]);
  });
});

describe('restore: started again on what it left halfway', () => {
  const REPO = {
    'base/base-a/base.mbstream': BASE_INFO,
    'base/base-a/binlog_info': BASE_INFO,
    'binlog/binlog.000002': 'LOG2\n',
    'binlog/binlog.000004': 'LOG4\n',
  };
  const WHOLE = { ...REPO, 'binlog/binlog.000003': 'LOG3\n' };
  const reason = (output: string) => /REFUSED: (.*)/.exec(output)?.[1];
  const kept = (data: string) => join(data, '.flui-refused');

  it('says each time, at once, why the first start broke off', () => {
    const { output, data, again } = restoreFrom(REPO);
    expect(reason(output)).toMatch(/binary logs jump from 2 to 4/);
    for (const _ of [1, 2]) {
      const next = again();
      expect(next.status).toBe(1);
      expect(reason(next.output)).toBe(reason(output));
      expect(next.output).not.toContain('WAITED');
      expect(refusalFrom(next.output)).toEqual(refusalFrom(output));
    }
    expect(readFileSync(kept(data), 'utf-8')).toBe(`${reason(output)}\n`);
  });

  it('is simply tried again when nothing was laid down yet', () => {
    const { status, data, again } = restoreFrom(WHOLE, { 'app/base': 1 });
    expect(status).toBe(1);
    expect(readdirSync(data)).toEqual([]);
    expect(again({ SILENT: '' }).status).toBe(0);
    expect(existsSync(kept(data))).toBe(false);
  });

  it('leaves its log to be read when the disk is full', () => {
    const { status, output, data, again } = restoreFrom(REPO, {}, undefined, {
      FREE: '3',
    });
    expect(status).toBe(1);
    expect(reason(output)).toMatch(/jump from 2 to 4/);
    expect(existsSync(kept(data))).toBe(false);
    const next = again();
    expect(next.status).toBe(1);
    expect(next.output).toMatch(
      /WAITED[^]*REFUSED: the data directory is not empty/,
    );
    expect(next.output.split('WAITED')[0]).not.toContain('REFUSED');
    expect(refusalFrom(next.output)).toBeNull();
    expect(existsSync(kept(data))).toBe(false);
  });

  it('ends the same when its reason cannot be written', () => {
    const { data, again } = restoreFrom(WHOLE, { 'app/base': 1 });
    const { status, output } = again({
      SILENT: '',
      OPEN: 'mbstream: damaged',
      LOCK: data,
    });
    expect(status).toBe(1);
    expect(reason(output)).toBe('the base backup could not be extracted');
    expect(existsSync(kept(data))).toBe(false);
    chmodSync(data, 0o755);
  });

  it('lets no server start on it, also when it is not a restore any more', () => {
    const plain = { FLUI_MARIADB_RESTORE: '' };
    const half = restoreFrom(REPO);
    expect(half.again(plain).status).toBe(1);
    const whole = restoreFrom(WHOLE);
    expect(whole.status).toBe(0);
    expect(existsSync(kept(whole.data))).toBe(false);
    expect(whole.again(plain).status).toBe(0);
  });

  it('keeps no row and no password', () => {
    const { data } = restoreFrom(WHOLE, {}, undefined, {
      REPLAY:
        "INSERT INTO t VALUES ('anna@acme.com')\nERROR 1062 (23000) at line 3: Duplicate entry 'anna@acme.com' for key 'email'",
    });
    expect(readFileSync(kept(data), 'utf-8')).toMatch(
      /^replaying the binary logs failed;[^\n']*\n$/,
    );
    const dies: string[] =
      readFileSync(RESTORE, 'utf-8').match(/\bdie ".*/g) ?? [];
    expect(dies.length).toBeGreaterThan(18);
    expect(dies.filter((line) => line.includes('$('))).toEqual([]);
  });
});

describe('restore: a storage that does not answer', () => {
  const repo = {
    'base/base-a/base.mbstream': BASE_INFO,
    'base/base-a/binlog_info': BASE_INFO,
    'binlog/binlog.000002': 'LOG2\n',
  };

  it.each(['app/base', 'app/base/base-a', 'app/binlog'])(
    'is not taken for one that has nothing: %s',
    (folder) => {
      const { status, output } = restoreFrom(repo, { [folder]: 1 });
      expect(status).not.toBe(0);
      expect(output).toMatch(/REFUSED: the backup storage could not be read/);
      expect(output).not.toMatch(/no base backup|not in the repository/);
    },
  );

  it.each([
    [{}, /no base backup had finished/],
    [
      { ...repo, 'binlog/binlog.000002': undefined, 'binlog/x': '' },
      /no binary logs are in the repository/,
    ],
    [
      {
        ...repo,
        'binlog/binlog.000002': undefined,
        'binlog/binlog.000003': '',
      },
      /ends inside binlog.000002, which is not in the repository\./,
    ],
  ])('says that it was read when it has nothing', (files, said) => {
    const { output } = restoreFrom(
      Object.fromEntries(
        Object.entries(files).filter(([, body]) => body !== undefined),
      ) as Record<string, string>,
    );
    expect(output).toMatch(said);
    expect(output).toMatch(/The storage was read whole\./);
  });
});

describe('shipper: a server it cannot follow', () => {
  function reader(says: string) {
    const bin = mkdtempSync(join(tmpdir(), 'reader-'));
    writeFileSync(
      join(bin, 'mariadb-binlog'),
      `#!/bin/bash\necho ${JSON.stringify(says)} >&2\nexit 1\n`,
    );
    chmodSync(join(bin, 'mariadb-binlog'), 0o755);
    return spawnSync(
      'bash',
      [
        '-c',
        [
          'set -uo pipefail',
          'log() { echo "[shipper] $*"; }',
          'mysql_cmd() { echo "binlog.000003 7133976"; }',
          'refresh_repo_list() { :; }; refresh_server_logs() { :; }; purge_floor() { :; }',
          // A busy machine can take over a second just to start the stand-in.
          'sleep() { wait "$READER_PID"; command sleep "$1"; }',
          `HOST=h PORT=1 DBPW=x SPOOL=${bin} READER_SAID=${bin}/said`,
          fn('start_reader'),
          'start_reader; echo "rc=$?"',
        ].join('\n'),
      ],
      {
        encoding: 'utf-8',
        env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: bin },
      },
    );
  }

  it('says it is the version, not that the database is out of reach', () => {
    const run = reader(
      "ERROR: Could not find server version: Master reported unrecognized MariaDB version '12.3.4-MariaDB-log'.",
    );
    expect(run.stdout).toContain('rc=2');
    expect(run.stdout).toContain('does not recognise');
    expect(run.stdout).not.toContain('retrying');
    expect(run.stderr).toContain('unrecognized MariaDB version');
  });

  it('keeps retrying a server that only did not answer', () => {
    const run = reader("ERROR: Failed on connect: Can't connect to server");
    expect(run.stdout).toContain('rc=1');
    expect(run.stdout).toContain('retrying next tick');
  });
});
