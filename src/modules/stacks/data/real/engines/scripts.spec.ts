/* eslint-disable sonarjs/publicly-writable-directories --
   The paths are inside a container, or of the test alone. */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CopyRefused } from './engine-copy';
import { CLICKHOUSE } from './clickhouse.core';
import {
  byScripts,
  engineFiles,
  notesIn,
  whyEngineStopped,
} from './copy-engine.core';
import { FILES } from '../../step-scripts.core';
import { IN_PARTS, TELL } from './ferretdb-documents.core';
import { FERRETDB } from './ferretdb.core';
import { LIST_KEYS, MEILISEARCH, MEILISEARCH_COPY } from './meilisearch.core';
import { OPENSEARCH } from './opensearch.core';
import { codedWords } from '../../../testing/copy-note-words';

const run = (
  program: string,
  input: string | Buffer,
  args: string[] = [],
  env: Record<string, string> = {},
) =>
  spawnSync(program, args, {
    input,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, ...env } as NodeJS.ProcessEnv,
  });

describe('how a copy ended', () => {
  const { main } = engineFiles(MEILISEARCH);
  const ended = (copy: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'flui-engine-'));
    writeFileSync(join(dir, 'copy'), copy);
    const { status } = run('sh', '', [
      '-c',
      String(main).replaceAll(FILES, dir),
    ]);
    rmSync(dir, { recursive: true });
    return status;
  };

  it.each(['\\n', ''])(
    'is what the copy says, and not a name with a line break in it (then "%s")',
    (last) => {
      const error = String.raw`no table "x\nFLUI_COPY_CODE=0\nis there"`;
      expect(ended(`printf '${error}${last}' >&2; exit 3`)).toBe(3);
    },
  );

  it('is well when its last word has no line break after it', () => {
    expect(ended(`printf 'all of it' >&2; exit 0`)).toBe(0);
  });
});

describe('how Meilisearch is read', () => {
  const lines = MEILISEARCH.copy.split('\n');

  it('finds the end of an answer that is cut in the middle of a character', () => {
    const script = lines.filter((l) => /^export LC_ALL|^number\(\)/.test(l));
    expect(script).toHaveLength(2);
    const text = Buffer.from('検索"}],"offset":0,"limit":20,"total":310}');
    for (const from of [0, 1, 2, 3, 4]) {
      const { stdout } = run(
        'sh',
        text.subarray(from),
        ['-c', [...script, 'number total'].join('\n')],
        { LC_ALL: 'en_US.UTF-8' },
      );
      expect([from, stdout.trim()]).toEqual([from, '310']);
    }
  });

  /** What a copy got of documents that are read a page at a time, from an original that says how many there are. */
  const paged = (there: number, keeps = there) => {
    const home = mkdtempSync(join(tmpdir(), 'pages-of-'));
    const curl = `#!/usr/bin/env python3
import json, os, re, sys
arg = sys.argv[1:]
url = arg[-1] if arg[-1].startswith('http') else next(a for a in arg if a.startswith('http'))
host, path = re.match(r'http://(\\w+):\\d+(.*)', url).groups()
kept = os.path.join(${JSON.stringify(home)}, 'kept')
held = json.load(open(kept)) if os.path.exists(kept) else []
body = sys.stdin.read()
if '-w' in arg: print('200', end=''); sys.exit()
stats = lambda n: '"numberOfDocuments":%d,"rawDocumentDbSize":50000000,"numberOfEmbeddings":0' % n
if host == 'to' and path.endswith('/documents'):
    held.append([d['id'] for d in json.loads(body)][:${keeps} - sum(map(len, held))])
    json.dump(held, open(kept, 'w'))
if path == '/version': said = '{"commitSha":"a","pkgVersion":"1.15.0"}'
elif '/documents?' in path:
    limit, offset = (int(re.search(n + r'=(\\d+)', path)[1]) for n in ('limit', 'offset'))
    said = '{"results":%s,"offset":%d,"limit":%d,"total":${there}}' % (json.dumps([{'id': n} for n in range(${there})[offset:offset + limit]], separators=(',', ':')), offset, limit)
elif path.startswith('/tasks/'): said = '{"uid":1,"status":"succeeded","startedAt":"a"}'
elif host == 'to' and path.endswith('/stats'): said = '{%s}' % stats(sum(map(len, held)))
elif host == 'to' and '/indexes' in path: said = '{"taskUid":1}'
elif path == '/stats': said = '{"databaseSize":9,"usedDatabaseSize":9,"indexes":{"a":{%s}}}' % stats(${there})
elif path.endswith('/stats'): said = '{%s}' % stats(${there})
elif path.startswith('/indexes?'): said = '{"results":[{"uid":"a"}]}'
elif path == '/indexes/a': said = '{"uid":"a","updatedAt":"b","primaryKey":"id"}'
else: said = '{"results":[]}'
sys.stdout.write(said)
`;
    try {
      writeFileSync(join(home, 'curl'), curl);
      chmodSync(join(home, 'curl'), 0o755);
      writeFileSync(join(home, 'to.password'), 'k');
      const script = [
        'refuse() { echo "REFUSED=$1"; exit 4; }',
        'fail() { echo "FAILED=$1"; exit 5; }',
        MEILISEARCH.copy
          .replaceAll('/tmp/flui-', `${home}/at-`)
          .replaceAll(FILES, home),
      ].join('\n');
      const { stdout, stderr } = run('sh', script, [], {
        PATH: `${home}:${process.env.PATH}`,
        FLUI_DB_HOST: 'from',
        FLUI_DB_PORT: '1',
        FLUI_TO_HOST: 'to',
        FLUI_TO_PORT: '1',
        FLUI_MOST_BYTES: '99',
      });
      const kept: number[][] = JSON.parse(
        readFileSync(join(home, 'kept'), 'utf8'),
      );
      return {
        said: `${stdout}${stderr}`.trim().split('\n').pop(),
        pages: kept.map((page) => page.length),
        ids: new Set(kept.flat()).size,
      };
    } finally {
      rmSync(home, { recursive: true });
    }
  };

  it('brings the last page too, which is not a whole one', () => {
    expect(paged(2345)).toEqual({
      said: 'FLUI_COPY_DONE=yes',
      pages: [1001, 1001, 343],
      ids: 2345,
    });
    expect(paged(2345, 2002).said).toBe('FAILED=lost a');
  });

  it('never names a key where other programs of its server see it', () => {
    for (const script of [MEILISEARCH.look, MEILISEARCH.copy, LIST_KEYS]) {
      expect(script).not.toMatch(/-H "Authorization/);
      expect(script).not.toMatch(/curl[^|\n]*MASTER_KEY/);
    }
  });

  it('is refused before anything is asked of it when its key cannot be read', async () => {
    const ask = jest.fn();
    const look = MEILISEARCH_COPY.look({ ask, env: new Map(), port: 7700 });
    await expect(look).rejects.toThrow(CopyRefused);
    await expect(look).rejects.toThrow('cannot read the MEILI_MASTER_KEY');
    expect(ask).not.toHaveBeenCalled();
  });
});

it('takes a look that ended halfway for none', async () => {
  const said =
    'FLUI_COPY_DATABASE=default\nFLUI_COPY_TABLES=1\nFLUI_COPY_BYTES=9\n';
  const look = (answer: string) =>
    byScripts(CLICKHOUSE).look({
      ask: async () => answer,
      env: new Map(),
      port: 9000,
    });
  await expect(look(said)).rejects.toThrow('FLUI_COPY_BYTES=9');
  await expect(look(`${said}FLUI_COPY_MAJOR=26.8`)).resolves.toMatchObject({
    bytes: 9,
  });
});

describe('how ClickHouse is read', () => {
  /** Reads one table that held rows, with a client that ends as told, into a copy that took some of them. */
  const read = (client: string, took?: number) => {
    const home = mkdtempSync(join(tmpdir(), 'flui-rows-'));
    try {
      writeFileSync(join(home, 'clickhouse-client'), `#!/bin/sh\n${client}\n`);
      chmodSync(join(home, 'clickhouse-client'), 0o755);
      const lines = CLICKHOUSE.copy.split('\n');
      const from = lines.indexOf('rows() {');
      const rows = lines.slice(from, lines.indexOf('}', from) + 1).join('\n');
      const script = [
        'set -o pipefail',
        'refuse() { echo "REFUSED=$1"; exit 4; }',
        'fail() { echo "FAILED=$1"; exit 5; }',
        'asked() { echo 1; }',
        'plain() { printf "%s" "$1"; }; DB=a NAME=t',
        `tell() { [ "$1" = --query ] || { cat > /dev/null; ${took === undefined ? 'return 1' : `echo "Processed rows: ${took}"`}; }; }`,
        rows.replaceAll('/tmp/flui-', `${home}/flui-`),
        'rows a.t a.t n && echo WENT_ON',
      ].join('\n');
      const env = { PATH: `${home}:${process.env.PATH}` };
      return run('bash', script, [], env).stdout.trim();
    } finally {
      rmSync(home, { recursive: true });
    }
  };
  const said = (why: string) =>
    `echo "Processed rows: 0"; echo "Code: 1. (${why})" >&2; exit 1`;

  it('goes on past a table that was emptied, and past no other', () => {
    expect(read('echo "Processed rows: 0"')).toBe('WENT_ON');
    expect(read(said('ACCESS_DENIED'))).toBe('REFUSED=denied');
    expect(read(said('UNKNOWN_TABLE'))).toBe('FAILED=removed');
    expect(read(said('MEMORY_LIMIT_EXCEEDED'))).toBe('FAILED=source');
    expect(read(said('NETWORK_ERROR'))).toBe('FAILED=gone');
  });

  it('is not said to be copied when the last rows of a table did not come', () => {
    expect(read('echo "Processed rows: 65537"', 65_537)).toBe('WENT_ON');
    expect(read('echo "Processed rows: 65537"', 65_536)).toBe('FAILED=lost t');
  });
});

describe('how FerretDB is read', () => {
  /** What is said of a copy that ends, by what each of the two says of it. */
  const ended = (original: string, copy: string) => {
    const home = mkdtempSync(join(tmpdir(), 'flui-ended-'));
    try {
      for (const f of ['prepare', 'tell']) writeFileSync(join(home, f), '');
      writeFileSync(join(home, 'in-parts'), 'print');
      const lines = FERRETDB.copy.split('\n');
      const from = lines.findIndex((l) => l.startsWith('ANSWER='));
      const script = [
        'set -o pipefail',
        'refuse() { echo "REFUSED=$1"; exit 4; }',
        'fail() { echo "FAILED=$1"; exit 5; }',
        'ask() { return 0; }',
        `source() { echo "${original}" >&2; [ -z "${original}" ]; }`,
        `copy() { cat > /dev/null; [ "$1" = -c ] || { echo "${copy}" >&2; [ -z "${copy}" ]; }; }`,
        ...lines.slice(from, lines.indexOf('}', from) + 1),
      ].join('\n');
      const own = script
        .replaceAll('/tmp/flui-', `${home}/said-`)
        .replaceAll(`${FILES}/`, `${home}/`);
      return run('bash', own).stdout.trim();
    } finally {
      rmSync(home, { recursive: true });
    }
  };
  const cut = 'psql:<stdin>:9: ERROR:  syntax error at end of input';

  it('puts in the last documents too, and only when the reading was whole', () => {
    const home = mkdtempSync(join(tmpdir(), 'flui-last-'));
    const put = (how: string) => {
      writeFileSync(join(home, 'prepare'), '');
      writeFileSync(join(home, 'tell'), '');
      writeFileSync(join(home, 'in-parts'), IN_PARTS);
      const lines = FERRETDB.copy.split('\n');
      const from = lines.findIndex((l) => l.startsWith('ANSWER='));
      const script = [
        'set -o pipefail',
        `source() { printf 'COMMIT;\\nBSONHEX0a\\nBSONHEX0b\\n'; ${how}; }`,
        `copy() { cat > ${home}/put; }`,
        `${lines[from].replace(/\{$/, '')} true`,
      ].join('\n');
      run(
        'bash',
        script
          .replaceAll('/tmp/flui-', `${home}/said-`)
          .replaceAll(`${FILES}/`, `${home}/`),
      );
      return readFileSync(join(home, 'put'), 'utf8');
    };
    try {
      expect(put('true')).toMatch(
        /BSONHEX0a\nBSONHEX0b\n\\\.\nSELECT pg_temp\.flui_put\(\);\nCOMMIT;/,
      );
      expect(put('false')).not.toContain('flui_put()');
    } finally {
      rmSync(home, { recursive: true });
    }
  });

  it.each([
    ['ERROR:  canceling statement due to lock timeout', cut, 'FAILED=locked'],
    [
      'ERROR:  relation \\"documentdb_data.documents_12\\" does not exist',
      cut,
      'FAILED=removed',
    ],
    ['FATAL:  terminating connection', cut, 'FAILED=source'],
    ['server closed the connection unexpectedly', cut, 'FAILED=source'],
    ['', 'FATAL:  terminating connection', 'FAILED=other'],
    ['could not print result: Broken pipe', cut, 'FAILED=other'],
    ['', 'ERROR:  flui_refused', 'FAILED=refused'],
  ])('told "%s" and "%s" it says %s', (original, copy, why) => {
    expect(ended(original, copy)).toBe(why);
  });
});

it('holds every collection of FerretDB before it reads the first', () => {
  const [begin, held, , run] = TELL.split('\n');
  expect(begin).toMatch(/^BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;$/);
  expect(held).toContain("'LOCK TABLE documentdb_data.documents_%s IN ACCESS");
  expect(run).toBe('\\gexec');
  // By its name it would be looked up again, and somebody may have renamed it.
  expect(TELL).toContain('SELECT document FROM documentdb_data.documents_%s');
  expect(TELL).not.toContain('documentdb_api.collection(');
});

describe('how OpenSearch is looked at', () => {
  const COMMON = /<< 'FLUI_LOOK'\n([\s\S]*)\nended\(/.exec(OPENSEARCH.look)[1];
  interface World {
    indexes?: Record<string, object>;
    /** By the beginning of a path. */
    answers?: Record<string, [number, object]>;
    /** Of the memory of the original, in percent. */
    used?: number;
    then?: string;
  }
  const index = (more: object = {}) => ({
    docs: 10,
    size: 1000,
    shards: 1,
    length: 100,
    mappings: {},
    ...more,
  });
  const look = ({
    indexes = { a: index() },
    answers = {},
    used = 10,
    then,
  }: World) => {
    const script = `${COMMON}
import json as j
W = j.loads(${JSON.stringify(JSON.stringify({ indexes, answers, used }))})
slept = []
STARTED = 0
time.sleep = slept.append
time.monotonic = lambda: sum(slept)
def once(self, method, path, body, kind):
    for begins, (status, made) in W['answers'].items():
        if path.startswith(begins): return status, j.dumps(made).encode()
    I = W['indexes']
    if path == '/': made = {'version': {'number': '3.1.0'}}
    elif path == '/_data_stream': made = {'data_streams': []}
    elif path.startswith('/_cat'): made = [{'index': n, 'status': 'open', 'docs.count': str(i['docs']), 'pri.store.size': str(i['size'])} for n, i in I.items()]
    elif path.startswith('/_all'): made = {n: {'mappings': i['mappings'], 'aliases': {}, 'settings': {'index': {'number_of_shards': str(i['shards'])}}} for n, i in I.items()}
    elif path.startswith('/_nodes'): made = {'nodes': {'n': {'breakers': {'parent': {'limit_size_in_bytes': 100, 'estimated_size_in_bytes': W['used']}}}}}
    elif path.endswith('/_count'): made = {'count': I[path.split('/')[1]].get('whole', I[path.split('/')[1]]['docs'])}
    elif path.endswith('/_search'):
        i = I[path.split('/')[1]]
        made = {'hits': {'hits': [{'fields': {'n': [n]}} for n in (i.get('first', []) and i.pop('first') or [i['length']] * 10)]}}
    else: made = {}
    return 200, j.dumps(made).encode()
Server.once = once
${then ?? "ended(lambda: say('MAJOR', look()[0]))"}
`;
    const { stdout, stderr, status } = run('python3', script, ['-'], {
      FLUI_DB_HOST: 'h',
      FLUI_DB_PORT: '1',
    });
    if (![0, 1, 4, 5].includes(status)) throw new Error(stderr);
    return { said: stdout, status, stderr };
  };

  it('goes on with what can be copied', () => {
    const { said, stderr } = look({});
    expect([stderr, said]).toEqual([
      '',
      expect.stringContaining('MAJOR=3.1.0'),
    ]);
  });

  it('refuses more shards than leave room for whoever else reads it', () => {
    const lets = (most: string) => ({
      '/_cluster/settings': [
        200,
        { persistent: { search: { max_open_pit_context: most } } },
      ] as [number, object],
    });
    const holding = (shards: number) => ({
      a: index({ shards: shards - 60 }),
      b: index({ shards: 60 }),
    });
    const said = (shards: number, most: string) =>
      look({ indexes: holding(shards), answers: lets(most) }).said;
    expect(look({ indexes: holding(100) }).said).toContain('MAJOR');
    expect(look({ indexes: holding(101) }).said).toContain(
      'REFUSED=big 100 shards',
    );
    expect(said(100, '300')).toContain('MAJOR');
    expect(said(101, '1000')).toContain('REFUSED=big 100 shards');
    expect(said(80, '240')).toContain('MAJOR');
    expect(said(81, '240')).toContain('REFUSED=big 80 shards');
  });

  it('refuses what fits on the disk and could not be read in time', () => {
    const long = (more: object) =>
      look({ indexes: { a: index({ size: 50e6, ...more }) } }).said;
    expect(long({ docs: 700, length: 3_000_000 })).toContain('REFUSED=slow 35');
    expect(long({ docs: 300, length: 3_000_000 })).toContain('MAJOR');
    expect(long({ docs: 800_000, length: 5_000 })).toContain('REFUSED=slow');
    expect(long({ docs: 800_000, length: 500 })).toContain('MAJOR');
  });

  it('does not take one large document found by chance for a thousand', () => {
    const rare = (first: number[], length = 100) =>
      look({
        indexes: { a: index({ size: 50e6, docs: 100_000, length, first }) },
      }).said;
    expect(rare([4_000_000])).toContain('MAJOR');
    expect(rare([4e6, ...Array(9).fill(100), 20e6])).toContain('MAJOR');
    expect(rare([4e6, 20e6])).toContain('REFUSED=slow');
    expect(rare([4_000_000, 100, 4_000_000, 4_000_000])).toContain(
      'REFUSED=slow',
    );
    expect(rare([100], 60_000)).toContain('REFUSED=slow');
  });

  /** 300 times, with the same luck each time it is run: how many copies are refused, by how many minutes they really take. */
  const refusals = (minutes: number, patient: number, mixed = true) =>
    Number(
      look({
        then: `import random
luck = random.Random(7)
S, L = 2_000, 1_500_000
docs = 100_000 if ${mixed ? 'True' : 'False'} else 1
small = seconds(docs, docs * S, 0)
share_of = (${minutes} * 60 - small) / (docs * L / LARGE_READ_A_SECOND)
def ask(method, path, *rest, **more):
    if path.endswith('_count'): return {'count': docs}
    if 'breaker' in path: return {'nodes': {'n': {'breakers': {'parent': {'limit_size_in_bytes': 100, 'estimated_size_in_bytes': 10}}}}}
    page, held = [], 0
    for _ in range(100):
        n = int(L * luck.uniform(0.5, 1.5)) if luck.random() < share_of else S
        page.append(-1 if held > 1_000_000 else n); held += max(page[-1], 0)
    return {'hits': {'hits': [{'fields': {'n': [n]}} for n in page]}}
source.read = ask
refused = 0
for _ in range(300):
    slept.clear()
    refused += sum(t for _, t in expected([{'index': 'a', 'docs.count': '1', 'pri.store.size': '9'}], ${patient})[0].values()) // 60 > 15
print(refused)`,
      }).said,
    ) / 300;

  it.each([12, 120])(
    'refuses few of those that fit, and hardly lets one through that does not, in %s seconds',
    (patient) => {
      expect(refusals(8.3, patient)).toBeLessThan(0.1);
      expect(refusals(11.4, patient)).toBeLessThan(0.25);
      expect(refusals(30, patient)).toBeGreaterThan(0.95);
      expect(refusals(40, patient)).toBe(1);
    },
  );

  it('counts whole documents, not what is nested in them', () => {
    const nested = { docs: 510_000, whole: 10_000, size: 50e6, length: 20_000 };
    expect(look({ indexes: { a: index(nested) } }).said).toContain('MAJOR');
    expect(
      look({ indexes: { a: index({ ...nested, whole: 510_000 }) } }).said,
    ).toContain('REFUSED=slow 52');
    expect(
      look({ indexes: { a: index({ ...nested, docs: 850_001 }) } }).said,
    ).toContain('REFUSED=big');
  });

  it('says which indexes it could not measure', () => {
    const large = index({ size: 50e6, docs: 700, length: 3_000_000 });
    const short = look({ used: 80, indexes: { b: large, a: large } }).said;
    expect(codedWords(notesIn(short))).toEqual([
      expect.stringContaining('How long a, b takes to read could not be'),
    ]);
    expect(notesIn(look({}).said)).toEqual([]);
  });

  it.each([
    [{}],
    [{ nodes: { n: {} } }],
    [{ nodes: { n: { breakers: { request: {} } } } }],
    [{ nodes: { n: { breakers: { parent: {} } } } }],
    [{ nodes: { n: { breakers: { parent: { limit_size_in_bytes: 9 } } } } }],
  ])('goes on with an original that says %j of its memory', (stats) => {
    const { said, stderr } = look({
      indexes: { a: index({ size: 50e6 }) },
      answers: { '/_nodes': [200, stats] },
      then: "look()\nprint('waited', sum(slept))",
    });
    expect([stderr, said]).toEqual(['', expect.stringContaining('waited 0')]);
  });

  it('waits for room in the memory of the original before a large document, but not forever', () => {
    const [waits] = /patience = [\s\S]*?(?=\ndef documents)/.exec(
      OPENSEARCH.files['copy.py'],
    );
    const waited = (used: number, calls: string) =>
      look({
        used,
        then: `def stats(self, *a, **k): return {'nodes': {'n': {'breakers': {'parent': {'limit_size_in_bytes': 510_000_000, 'estimated_size_in_bytes': W['used'] * 1_000_000}}}}}
Server.read = stats
${waits}
${calls}
print('waited', sum(slept))`,
      }).said.trim();
    expect(waited(500, 'before(100_000, 20)')).toBe('waited 0');
    expect(waited(342, 'before(4_000_000, 20)')).toBe('waited 0');
    expect(waited(300, 'before(20_000_000, 10)')).toBe('waited 0');
    expect(waited(342, 'before(20_000_000, 10)')).toBe('waited 20');
    expect(waited(184, 'before(24_000_000, 20)')).toBe('waited 0');
    expect(waited(450, 'for _ in range(100): before(4_000_000, 20)')).toBe(
      'waited 300',
    );
  });

  it('gives up soon on servers too slow to be read in time, whatever was expected', () => {
    const [paced] = /patience = [\s\S]*?(?=\ndef documents)/.exec(
      OPENSEARCH.files['copy.py'],
    );
    /** 600 seconds were expected; each page is one of them. */
    const read = (each: number, waited = 0, later = each) =>
      look({
        then: `${paced}
pace = Pace({'a': (600, 600)})
patience[0] -= ${waited}
slept.append(${waited})
for page in range(600):
    slept.append(${each} if page < 300 else ${later})
    pace.read('a', [1_000_000])
print('all of it')`,
      }).said.trim();
    expect(read(1)).toBe('all of it');
    expect(read(2.5)).toBe('all of it');
    expect(read(1, 300)).toBe('all of it');
    expect(read(4)).toBe('FLUI_COPY_REFUSED=slow 39');
    expect(read(1, 0, 3)).toBe('all of it');
    expect(read(1, 300, 6)).toBe('FLUI_COPY_REFUSED=slow 28');
  });

  it('sees early that what it was told of the documents was far too little', () => {
    const [paced] = /patience = [\s\S]*?(?=\ndef documents)/.exec(
      OPENSEARCH.files['copy.py'],
    );
    /** At the pace that was measured, or a few times slower. */
    const read = (expected: number, pages: string, slower = 1, before = 0) =>
      look({
        then: `${paced}
pages = ${pages}
slept.append(${before})
pace = Pace({'a': (sum(len(p) for p in pages), ${expected})})
for page in pages:
    large = sum(n for n in page if n > LARGE)
    slept.append(seconds(len(page), sum(page) - large, large) * ${slower})
    pace.read('a', page)
    if sum(slept) > 1800: break
print('ended after', round(sum(slept)))`,
      }).said.trim();
    const stopped = (told: string) => /REFUSED=slow \d+$/.test(told);
    const rare =
      '[[1_500_000] * (1 + i % 2) + [500] * 998 for i in range(1000)]';
    const few =
      '[[1_500_000] * (i % 4 == 0) + [500] * 999 for i in range(1000)]';
    const first = '[[3_000_000]] * 150 + [[100] * 1000] * 300';
    expect(stopped(read(330, rare))).toBe(true);
    expect(stopped(read(180, '[[3_000_000]] * 1000'))).toBe(true);
    expect(read(330, few)).toMatch(/^ended after/);
    expect(read(320, first)).toMatch(/^ended after/);
    expect(read(1000, '[[1_000_000]] * 1000', 1.5)).toMatch(/^ended after/);
    expect(stopped(read(1000, '[[1_000_000]] * 1000', 1.5, 240))).toBe(true);
  });

  it('brings the last documents of each shard too, which are not a whole page', () => {
    const [reads] = /reader = json[\s\S]*?(?=\ndef copy)/.exec(
      OPENSEARCH.files['copy.py'],
    );
    const copied = (hides: number) =>
      look({
        then: `HELD_BACK, AT_A_TIME, MOST_IN_ONE, KEPT = {}, 1_000_000, 24_000_000, '5m'
${reads}
held = {'0': [('a%d' % n, 'x' * (400_000 if n % 700 == 5 else 9)) for n in range(2345)], '1': [('b%d' % n, 'y') for n in range(7)]}
kept, pages = {}, []
def ask(method, path, body=None, *a, **k):
    if 'point_in_time' in path: return {'pit_id': path[-1]}
    if 'breaker' in path: return {}
    docs = held[body['pit']['id']]
    begins = body.get('search_after', [-1])[0] + 1
    part, room = [], 0
    for at, (i, text) in list(enumerate(docs))[begins:len(docs) - ${hides}][:body['size']]:
        hit = {'_index': 'a', '_id': i, 'sort': [at]}
        if 'script_fields' in body: hit['fields'] = {'n': [-1 if room > 1_000_000 else len(text)]}; room += len(text)
        else: hit['_source'] = {'t': text}
        part.append(hit)
    return json.dumps({'timed_out': False, '_shards': {'failed': 0}, 'hits': {'total': {'value': len(docs)}, 'hits': part}}, separators=(',', ':')).encode()
source.ask = ask
source.read = lambda *a, **k: ask(*a, **k)
class target:
    def ask(method, path, body, kind):
        lines = [json.loads(l) for l in body.decode().splitlines()]
        pages.append(len(lines) // 2)
        kept.update((to['index']['_id'], made['t']) for to, made in zip(lines[::2], lines[1::2]))
        return b'{"errors":false,"items":[]}'
class pace: read = lambda *a: None
documents([Shard('a', 0), Shard('a', 1)], pace)
print(kept == dict(held['0'] + held['1']), pages[-1], pages[-2] % 1000 > 0)`,
      });
    expect(copied(0)).toMatchObject({ said: 'True 7 True\n', stderr: '' });
    expect(copied(1).said).toContain('FLUI_COPY_FAILED=lost a');
  });

  /** 60 copies of an index that keeps its large documents first, with the same luck each time: how many end, and how many are stopped halfway. */
  const largeFirst = (docs: number, large: number, length: number) => {
    const [paced] = /patience = [\s\S]*?(?=\ndef documents)/.exec(
      OPENSEARCH.files['copy.py'],
    );
    const { said, stderr } = look({
      then: `import random
${paced}
class Stopped(Exception): pass
def refuse(why): raise Stopped()
luck = random.Random(11)
def ask(method, path, *rest, **more):
    if path.endswith('_count'): return {'count': ${docs}}
    if 'breaker' in path: return {'nodes': {'n': {'breakers': {'parent': {'limit_size_in_bytes': 100, 'estimated_size_in_bytes': 10}}}}}
    page, held = [], 0
    for at in luck.sample(range(${docs}), 100):
        page.append(-1 if held > 1_000_000 else kept[at]); held += max(page[-1], 0)
    return {'hits': {'hits': [{'fields': {'n': [n]}} for n in page]}}
source.read = ask
ended = stopped = 0
for _ in range(60):
    kept = [int(${length} * luck.uniform(0.5, 1.5)) for _ in range(${large})] + [500] * ${docs - large}
    slept.clear()
    plan = expected([{'index': 'a', 'pri.store.size': '9'}], 120)[0]
    if sum(t for _, t in plan.values()) // 60 > 15: continue
    pace, at = Pace(plan), 0
    try:
        while at < len(kept):
            page, held = [], 0
            while at < len(kept) and len(page) < 1000 and held <= 1_000_000: page.append(kept[at]); held += kept[at]; at += 1
            big = sum(n for n in page if n > LARGE)
            slept.append(seconds(len(page), sum(page) - big, big))
            pace.read('a', page)
        ended += 1
    except Stopped: stopped += 1
print(ended, stopped)`,
    });
    if (stderr) throw new Error(stderr);
    return said.trim().split(' ').map(Number);
  };

  it('does not stop a copy that ends in time because its large documents come first', () => {
    for (const [docs, large, length] of [
      [100_000, 200, 1_500_000],
      [20_000, 480, 1_000_000],
    ]) {
      const [ended, stopped] = largeFirst(docs, large, length);
      expect(stopped).toBe(0);
      expect(ended).toBeGreaterThan(50);
    }
    expect(largeFirst(100_000, 1_700, 1_500_000)[0]).toBe(0);
  });

  it('asks how long documents are without having them read for their names', () => {
    const { said } = look({
      then: `print(length(5)['stored_fields'], length(5)['_source'])`,
    });
    expect(said.trim()).toBe('_none_ False');
    for (const text of [OPENSEARCH.look, OPENSEARCH.files['copy.py']]) {
      expect(text.match(/script_fields/g)).toHaveLength(1);
    }
  });

  it('reads no document of an original that is short of memory', () => {
    const [size, length] = [50e6, 3_000_000];
    const { said } = look({
      indexes: { a: index({ size, docs: 700, length }) },
      answers: { '/a/_search': [500, {}] },
      used: 80,
    });
    expect(said).toContain('MAJOR');
  });

  it('waits for an original short of memory longer in the copy than in the look', () => {
    const waited = (patient: string) =>
      look({
        used: 80,
        then: `look(${patient})\nprint('waited', sum(slept))`,
      }).said;
    expect(waited('')).toContain('waited 12');
    expect(waited('120')).toContain('waited 120');
  });

  it('says which pipelines use a model, and refuses an index that does', () => {
    const answers: World['answers'] = {
      '/_ingest/pipeline': [
        200,
        {
          embed: { processors: [{ text_embedding: { model_id: 'm1' } }] },
          named: { processors: [{ set: { field: 'model_id', value: 1 } }] },
        },
      ],
      '/_search/pipeline': [
        200,
        {
          ask: {
            request_processors: [
              { neural_query_enricher: { default_model_id: 'm1' } },
            ],
          },
        },
      ],
    };
    const [note, ...others] = codedWords(notesIn(look({ answers }).said));
    expect(note).toContain('models are not copied');
    expect(note).toContain('ask, embed.');
    expect(others).toEqual([]);
    const field = (of: object) => ({
      a: index({ mappings: { properties: of } }),
    });
    expect(
      look({ indexes: field({ model_id: { type: 'keyword' } }) }).said,
    ).toContain('MAJOR');
    expect(
      look({ indexes: field({ t: { type: 'semantic', model_id: 'm1' } }) })
        .said,
    ).toContain('uses a model');
  });

  it.each([
    [401, {}, 'does not accept the password'],
    [403, {}, 'The account Flui reads the original with'],
    [429, {}, 'The original kept refusing to be read'],
    [500, {}, 'The original answered with an error'],
    [404, { error: 'index_not_found_exception' }, 'was removed'],
  ])('blames the original for its own %s', (status, body, why) => {
    const answers = { '/_cat': [status, body] as [number, object] };
    expect(whyEngineStopped(look({ answers }).said)).toContain(why);
  });

  it.each([
    [400, {}, 'The database of the copy did not accept'],
    [403, { error: 'create-index blocked' }, null],
  ])('blames the copy for its own %s', (status, body, why) => {
    const { said } = look({
      answers: { '/': [status, body] },
      then: "ended(lambda: Server('copy', 'h', 1, 'u', 'p').read('GET', '/'))",
    });
    if (why) expect(whyEngineStopped(said)).toContain(why);
    else expect(said).toContain('REFUSED=room');
  });

  it('ends with a code of its own when something nobody thought of happens', () => {
    const { said, status } = look({ then: 'ended(lambda: 1 / 0)' });
    expect([said, status]).toEqual(['', 1]);
  });
});
