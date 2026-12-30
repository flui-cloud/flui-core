jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { runPiped } from '../../../backups/testing/load-run';
import { familyOf } from '../step-scripts.core';
import { restoredObjects } from './restored-job.core';
import {
  DumpFacts,
  dumpEnv,
  dumpFetches,
  dumpFiles,
} from './restored-scripts.core';

/** As the real ones, both clients run what follows `\!` in a script, unless they are told not to. */
const TOOLS = {
  psql: String.raw`#!/bin/bash
SQL=""; FROM=""
while [ $# -gt 0 ]; do case "$1" in -c) SQL="$2" ;; -f) FROM="$2" ;; esac; shift; done
if [ "$FROM" = /dev/fd/3 ]; then
  SQL=$(cat /dev/fd/3)
  case "$SQL" in *'\watch'*) exec sleep 15 ;; esac
  case "$SQL" in *'\set '*) cat >> "$STAND/given" ;; esac
  case "$SQL" in *"SELECT count(*) FROM pg_class c"*|*"TEMP TABLE entry"*) echo 0 ;; esac
elif [ -n "$FROM" ]; then SQL=$(cat "$FROM"); printf '%s\n' "$SQL" | sed -n 's/^\\!//p' | sh; fi
printf '%s\n' "$SQL" >> "$STAND/asked"
case "$SQL" in
  *server_version_num*) echo 17 ;;
  *is_superuser*) cat "$STAND/superuser" 2> /dev/null || echo on ;;
esac
`,
  pg_restore: String.raw`#!/bin/bash
BREAKS=$(cat "$STAND/breaks" 2> /dev/null)
for LAST; do :; done
case "$1" in
  -l) if [ "$LAST" = -l ]; then head -c 4 > /dev/null; elif [ ! -s "$LAST" ]; then exit 1; fi
    cat "$STAND/list" 2> /dev/null; [ "$BREAKS" != list ]; exit ;;
  --file=-) exit ;;
esac
case "$*" in *"/head "*) ;; *) head -c 1000 >> "$STAND/loaded" ;; esac
echo "$*" >> "$STAND/how"
[ "$BREAKS" != load ]
`,
  mariadb: String.raw`#!/bin/bash
case " $* " in
  *VERSION*) echo 11 ;;
  *" -e "*) echo 0 ;;
  *" --binary-mode --local-infile=0 "*) cat >> "$STAND/loaded"; [ ! -e "$STAND/breaks" ] ;;
  *) tee -a "$STAND/loaded" | sed -n 's/^\\!//p' | sh ;;
esac
`,
  rclone: String.raw`#!/bin/bash
[ "$1" != lsf ] || { [ ! -e "$STAND/$2" ] || echo "$2"; exit 0; }
echo "$2" >> "$STAND/read"
cat "$STAND/$2"
[ "$(cat "$STAND/silent" 2> /dev/null)" != "$(wc -l < "$STAND/read" | tr -d ' ')" ] || exit 1
`,
};

const JOB = {
  id: 'run1',
  into: { host: 'h', port: 1, user: 'shop', database: 'd', password: 'p' },
  mostBytes: 1000,
  own: { database: 'own', role: 'shop', password: 'new' },
};
const HELD: DumpFacts = {
  user: 'shop',
  declared: 'd',
  database: 'd',
  bytes: 1,
  major: '17',
  hasDescription: true,
};
const OWN = { ...HELD, database: 'own' };
const WITH_RIGHTS = { ...HELD, major: '11' };
const OF_MARIADB = { ...WITH_RIGHTS, hasDescription: false };

/** `silent`: which of the reads the storage does not finish. */
function load(
  engine: 'postgres' | 'mariadb',
  stored: Record<string, string | Buffer>,
  { from = HELD, silent = 0, breaks = '' } = {},
) {
  const stand = mkdtempSync(join(tmpdir(), 'restored-'));
  const put = (name: string, text: string | Buffer) =>
    writeFileSync(join(stand, name), text, { mode: 0o755 });
  for (const [name, text] of Object.entries({ ...TOOLS, ...stored })) {
    put(name, text);
  }
  if (silent) put('silent', `${silent}`);
  if (breaks) put('breaks', breaks);
  const family = familyOf(engine);
  const files = dumpFiles(family, JOB, from);
  put('to.password', files['to.password']);
  put('to.role', files['to.role']);
  const ran = runPiped(
    String(files.copy).replaceAll('/flui/', `${stand}/`),
    dumpFetches(family, from),
    {
      ...dumpEnv(JOB, from),
      PATH: `${stand}:${process.env.PATH}`,
      STAND: stand,
      // Old shells have none, and it must be nobody's there.
      BASHPID: '999999',
      FLUI_REMOTE: 'dump',
      FLUI_REMOTE_DATABASE: 'roles',
    },
  );
  const read = (name: string) =>
    existsSync(join(stand, name))
      ? readFileSync(join(stand, name), 'utf8')
      : '';
  return { ...ran, read, has: (name: string) => existsSync(join(stand, name)) };
}

const ran = (name: string) => String.raw`\! touch "$STAND/${name}"`;
const SQL = gzipSync(`${ran('data')}\nINSERT 1;\n-- Dump completed on x\n`);
const ROLES = JSON.stringify({ flui: 1, database: { name: ran('before') } });

it('loads a dump, and what recreates its roles, as nothing but SQL', () => {
  const own = load('postgres', { dump: 'PGDMP', roles: ROLES }, { from: OWN });
  expect(own.stdout).toContain('FLUI_COPY_DONE=yes');
  expect(own.status).toBe(0);
  expect(own.read('read')).toBe('dump\nroles\ndump\n');
  expect(own.read('loaded')).toBe('PGDMP');
  expect(own.read('how')).toContain("dbname='own'");
  expect(own.read('given')).toContain('touch');
  expect(own.read('asked')).toMatch(/CREATE ROLE[^]*CREATE DATABASE/);
  expect(own.read('asked')).toContain(`ALTER ROLE "shop" PASSWORD 'new'`);
  const sql = load('mariadb', { dump: SQL }, { from: OF_MARIADB });
  expect(sql.stdout).toContain('FLUI_COPY_DONE=yes');
  expect(sql.read('loaded')).toContain('INSERT 1');
  for (const name of ['before', 'data']) {
    expect([own.has(name), sql.has(name)]).toEqual([false, false]);
    expect(own.stdout + sql.stdout).not.toContain('touch');
  }
});

it('reads no more than the dump when there is nothing beside it', () => {
  const { status, read } = load(
    'postgres',
    { dump: 'PGDMP' },
    { from: { ...HELD, hasDescription: false } },
  );
  expect(status).toBe(0);
  expect(read('read')).toBe('dump\ndump\n');
  expect(read('how')).toContain('--no-owner --no-acl');
});

it.each([
  ['with its roles', 'on', false],
  ['without them when its user may not make them', 'off', true],
])('loads the declared database %s', (_how, superuser, isLost) => {
  const { status, stdout, read } = load('postgres', {
    dump: 'PGDMP',
    roles: ROLES,
    superuser,
  });
  expect(status).toBe(0);
  expect(read('read')).toBe('dump\nroles\ndump\n');
  expect(read('how').includes('--no-owner')).toBe(isLost);
  expect(stdout.includes('FLUI_COPY_ROLES=lost')).toBe(isLost);
  expect(read('given').includes('touch')).toBe(!isLost);
  expect(read('asked')).not.toContain('CREATE DATABASE');
});

it('does not take a database of its own when nothing recreates its roles', () => {
  const { status, stdout, read } = load(
    'postgres',
    { dump: 'PGDMP' },
    { from: { ...OWN, hasDescription: false } },
  );
  expect({ status, loaded: read('loaded') }).toEqual({ status: 4, loaded: '' });
  expect(stdout).toContain('FLUI_COPY_REFUSED=database own');
});

it.each<['postgres' | 'mariadb', DumpFacts, number, boolean]>([
  ['postgres', HELD, 1, false],
  ['postgres', OWN, 2, false],
  ['postgres', HELD, 2, false],
  ['postgres', HELD, 3, true],
  ['mariadb', OF_MARIADB, 1, false],
  ['mariadb', OF_MARIADB, 2, true],
  ['mariadb', WITH_RIGHTS, 2, false],
  ['mariadb', WITH_RIGHTS, 3, true],
])(
  'says that the storage of a %s went silent, whichever read it was (%#)',
  (engine, from, silent, begun) => {
    const stored = {
      dump: engine === 'postgres' ? 'PGDMP' : SQL,
      roles: ROLES,
    };
    const { status, stdout, read } = load(engine, stored, { from, silent });
    expect(status).not.toBe(0);
    expect(stdout).toContain('FLUI_COPY_REFUSED=unread');
    expect(stdout).not.toContain('FLUI_COPY_DONE');
    expect(!!read('loaded')).toBe(begun);
    expect(read('asked')).not.toContain('CREATE DATABASE');
  },
);

it.each<['postgres' | 'mariadb', DumpFacts, string, number, string]>([
  ['postgres', HELD, 'list', 1, 'FLUI_COPY_REFUSED=damaged'],
  ['postgres', HELD, 'load', 3, ''],
  ['postgres', OWN, 'load', 3, ''],
  ['mariadb', OF_MARIADB, 'load', 2, ''],
])(
  'tells a %s that could not be loaded from one whose storage stopped halfway (%#)',
  (engine, from, breaks, silent, own) => {
    const stored = {
      dump: engine === 'postgres' ? 'PGDMP' : SQL,
      roles: ROLES,
    };
    const broke = load(engine, stored, { from, breaks });
    expect(broke.status).not.toBe(0);
    expect(broke.stdout).toContain(own);
    expect(broke.stdout).not.toContain('unread');
    const cut = load(engine, stored, { from, breaks, silent });
    expect(cut.status).not.toBe(0);
    expect(cut.stdout).toContain('FLUI_COPY_REFUSED=unread');
  },
);

it('keeps the keys of the storage from what loads, and the password of the copy from what reads', () => {
  const family = familyOf('postgres');
  const { job } = restoredObjects({
    run: 'run1',
    namespace: 'shop',
    image: 'postgres:17',
    fetches: dumpFetches(family, OWN),
    files: dumpFiles(family, JOB, OWN),
    env: dumpEnv(JOB, OWN),
    reader: { FLUI_REMOTE: 'dump', FLUI_KEY: 'storage-key' },
    imagePullSecrets: [],
    tolerations: [],
  }) as any;
  const { spec } = job.spec.template;
  const [step, fetch] = spec.containers;
  expect(spec.initContainers).toEqual([]);
  expect(spec.shareProcessNamespace).toBe(false);
  expect(JSON.stringify(step)).not.toMatch(/FLUI_KEY|FLUI_REMOTE|secretKeyRef/);
  expect(JSON.stringify(fetch)).not.toMatch(/FLUI_TO_|flui-step/);
  const { items } = spec.volumes.at(-1).secret;
  expect(items.map((i: { key: string }) => i.key)).not.toContain('FLUI_KEY');
  expect(fetch.env.map((e: { name: string }) => e.name)).toEqual([
    'FLUI_REMOTE',
    'FLUI_KEY',
  ]);
});
