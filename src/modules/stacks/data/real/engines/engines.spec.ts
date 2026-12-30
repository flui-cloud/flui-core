/* eslint-disable sonarjs/publicly-writable-directories --
   The paths are inside a container, or of the test alone. */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../../../core/stack-snapshot.core';
import type { StepPlan } from '../../instance-data.core';
import { CopyRefused, EngineCopy, EngineSource } from './engine-copy';
import {
  copiedIn,
  engineCopyOf,
  inMemoryOnly,
  uncovered,
} from './engines.core';
import { GARAGE_COPY } from './garage.core';
import { REDIS_COPY } from './redis.core';
import { codedWords } from '../../../testing/copy-note-words';

const part = (
  label: string,
  image: string,
  engine: string | null,
  volumes = [{ name: 'data', mountPath: '/data', size: '2Gi' }],
) =>
  ({
    applicationId: label,
    label,
    name: label,
    image: { ref: image },
    configuration: {
      labels: engine ? { 'flui.cloud/db-engine': engine } : {},
      volumes,
    },
    variables: [],
  }) as unknown as SnapshotComponent;

const stack = (...components: SnapshotComponent[]) =>
  ({ components }) as StackSnapshot;
const labels = (components: SnapshotComponent[]) =>
  components.map((c) => c.label);

describe('what of a stack is copied while it runs', () => {
  const snapshot = stack(
    part('db', 'docker.io/library/postgres:17', 'postgres'),
    part('cache', 'docker.io/library/redis:8-alpine', 'redis'),
    part('queue', 'docker.io/valkey/valkey:9-alpine', 'valkey'),
    part('files', 'docker.io/dxflrs/garage:v2.5.0', 'garage'),
    part('sessions', 'docker.io/library/redis:8-alpine', 'redis', []),
    part('pages', 'docker.io/library/memcached:1.6', 'memcached', []),
    part('own', 'docker.io/library/redis:8-alpine', null),
    part('api', 'ghcr.io/acme/api:1', null, []),
  );

  it('takes the engines Flui knows, only with a volume and a declared kind', () => {
    expect(labels(copiedIn(snapshot))).toEqual([
      'db',
      'cache',
      'queue',
      'files',
    ]);
  });

  it('says which keep nothing on disk', () => {
    expect(labels(inMemoryOnly(snapshot))).toEqual(['sessions', 'pages']);
  });

  it('never counts one no step can work on as made anonymous', () => {
    const verified = (service: string): StepPlan => ({
      digest: 'd',
      steps: [
        {
          name: `clean ${service}`,
          sql: { service, file: 'clean.sql' },
          on: ['restored'],
          anonymizes: true,
          required: true,
          verify: { sql: 'select 0', expect: '0', service },
        } as never,
      ],
    });
    const plans = new Map([
      ['api', verified('db')],
      ['own', verified('cache')],
    ]);
    expect(labels(uncovered(snapshot, plans))).toEqual([
      'cache',
      'queue',
      'files',
    ]);
  });
});

const PASSWORDS = new Map([
  ['REDIS_PASSWORD', "o'pw"],
  ['GARAGE_DEFAULT_ACCESS_KEY', 'GKcopy'],
  ['GARAGE_DEFAULT_SECRET_KEY', 'secret-of-the-copy'],
]);

/** `execFileSync` throws an error that refers to itself, which Jest cannot report. */
const shell = (input: string): string => {
  const { stdout, stderr, status, error } = spawnSync('sh', [], {
    input,
    encoding: 'utf8',
    timeout: 20_000,
  });
  if (error || status) {
    throw new Error(`${error?.message ?? status} ${stderr} ${stdout}`);
  }
  return stdout;
};

/** What the watcher of a job prints until it has stopped the one that reads. */
const watched = (main: string, setup: string[]): string => {
  const giveWay = /^give_way\(\) \{$[\s\S]*?^\}$/m.exec(main)?.[0];
  expect(giveWay).toBeDefined();
  const script = [
    'D=$(mktemp -d); short() { false; }',
    ...setup,
    giveWay.replaceAll('/tmp/', '$D/'),
    'sleep 60 > /dev/null & READER=$!',
    'give_way "$READER"',
    'if wait "$READER"; then echo it stayed; fi',
  ].join('\n');
  return shell(script);
};

/** Runs one of the counts of a job on what it would have found. */
const counting = (
  main: string,
  from: RegExp,
  files: Record<string, string>,
  before = '',
): string => {
  const script = from.exec(main)?.[0];
  expect(script).toBeDefined();
  const folder = mkdtempSync(join(tmpdir(), 'engine-copy-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(folder, name), content);
    }
    return shell(
      `D='${folder}'\n${before}\n${script.replaceAll('/tmp/', '$D/')}`,
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

describe.each<[string, EngineCopy]>([
  ['Redis', REDIS_COPY],
  ['Garage', GARAGE_COPY],
])('the job that copies %s', (_name, engine) => {
  it('goes when its server runs out of memory, whatever it is at', () => {
    const answers = [
      'FLUI_LIMIT_BYTES=0; from() { echo used_memory_rss:1; }; has() { :; }',
      'FLUI_DB_HOST=x FLUI_DB_PORT=1; nc() { true; }',
      'short() { true; }',
    ];
    expect(watched(String(engine.files.main), answers)).toBe(
      'FLUI_COPY_GAVE_WAY=server\n',
    );
    expect(engine.whyNot('FLUI_COPY_GAVE_WAY=server')).toContain(
      'running out of memory, so the copy gave way',
    );
  });

  it('is the first its server stops, and looks at the room there before it reads', () => {
    const main = String(engine.files.main);
    const at = (what: string) => {
      expect(main).toContain(what);
      return main.indexOf(what);
    };
    const reads = at('READER=$!');
    expect(at('oom_score_adj')).toBeLessThan(reads);
    expect(at('-lt "$FLUI_DISK_BYTES"')).toBeLessThan(reads);
    expect(engine.whyNot('FLUI_COPY_GAVE_WAY=server\nFLUI_COPY_CUT=yes')).toBe(
      engine.whyNot('FLUI_COPY_GAVE_WAY=server'),
    );
  });

  it('is made of scripts a plain shell can run, with nothing secret in them', () => {
    const { files } = engine;
    for (const [name, script] of Object.entries(files)) {
      if (name.endsWith('.lua')) continue;
      execFileSync('sh', ['-n'], { input: script as string });
    }
    const secrets = Object.keys(engine.signIn(PASSWORDS) ?? {});
    expect(secrets.length).toBeGreaterThan(0);
    for (const name of secrets) expect(files).not.toHaveProperty(name);
  });
});

describe('Redis and Valkey', () => {
  const says = (...more: string[]) =>
    [
      'FLUI_COPY_NAME=valkey',
      'FLUI_COPY_VERSION=9.2.1',
      `FLUI_COPY_BYTES=${40 * 1024 ** 2}`,
      'FLUI_COPY_KEYS=52310',
      `FLUI_COPY_RSS=${90 * 1024 ** 2}`,
      `FLUI_COPY_LIMIT=${512 * 1024 ** 2}`,
      'FLUI_COPY_FORK=8138',
      `FLUI_COPY_FREE=${900 * 1024 ** 2}`,
      ...more,
    ].join('\n');
  const source = (said: string): EngineSource => ({
    ask: async () => said,
    env: new Map(),
    port: 6379,
  });

  it('tells how much memory the original has and may need', async () => {
    const facts = await REDIS_COPY.look(source(says()));
    expect(facts).toMatchObject({
      major: '9.2.1',
      bytes: 40 * 1024 ** 2,
      tells: {
        FLUI_LIMIT_BYTES: String(512 * 1024 ** 2),
        FLUI_FROM_FREE: String(900 * 1024 ** 2),
        FLUI_FROM_RSS: String(90 * 1024 ** 2),
      },
    });
    const notes = codedWords(facts.noted).join('\n');
    expect(notes).toContain('52,310 keys');
    expect(notes).toContain('90 MB in memory of the 512 MB it may have');
    expect(notes).toContain('(8 ms the last time)');
    expect(notes).toContain('may do it a second time');
    expect(facts.memory.requests).toBeGreaterThan(facts.bytes);
  });

  it('refuses one that could run out of memory, with its numbers', async () => {
    const refused = `FLUI_COPY_REFUSED=memory ${300 * 1024 ** 2} ${512 * 1024 ** 2}`;
    const asked = REDIS_COPY.look(source(refused));
    await expect(asked).rejects.toBeInstanceOf(CopyRefused);
    await expect(asked).rejects.toThrow(
      /holds 300 MB in memory and may have 512 MB.*at least 616 MB/s,
    );
  });

  it.each([
    [undefined, 0],
    [{ job: false, copy: false }, 0],
    [{ job: true, copy: false }, 1],
    [{ job: true, copy: true }, 3],
  ])('counts who else is on its server: %j', async (near, neighbours) => {
    let sent = '';
    const { env, port } = source('');
    const ask = async ([, , command]: string[]) => {
      const [, script] = /echo (\S+) \|/.exec(command);
      sent = Buffer.from(script, 'base64').toString();
      return says();
    };
    const facts = await REDIS_COPY.look({ ask, env, port }, near);
    expect(sent).toContain(`FLUI_NEIGHBOURS=${neighbours}\n`);
    expect(facts.disk.requests).toBeGreaterThan(facts.bytes);
    expect(facts.disk.limits).toBeGreaterThan(facts.disk.requests);
  });

  it('is refused when its server could not hold all of it, with the numbers', async () => {
    const refused = `FLUI_COPY_REFUSED=server ${3000 * 1024 ** 2} ${1024 ** 3}`;
    await expect(REDIS_COPY.look(source(refused))).rejects.toThrow(
      /may take 2\.9 GB of memory from its server.*only 1\.0 GB is left/,
    );
  });

  const COUNTED = /^counted\(\) \{$[\s\S]*?^\}$/m;
  const MISSING = /awk '\n {2}FILENAME == ARGV\[1\] \{ stay[\s\S]*?"\$D\/has"/;
  const redisMain = String(REDIS_COPY.files.main);

  it.each([
    [
      'Redis',
      '# Keyspace\r\ndb0:keys=100,expires=30,avg_ttl=5,subexpiry=10\r\ndb3:keys=2,expires=0,avg_ttl=0,subexpiry=0\r\n',
      'db0 60 30\ndb3 2 0\n',
    ],
    [
      'Valkey',
      '# Keyspace\r\ndb0:keys=100,expires=30,avg_ttl=5,keys_with_volatile_items=10\r\n',
      'db0 60 30\n',
    ],
  ])('counts the keys of %s that stay and that end', (_n, info, counted) => {
    const run = `I="$(cat "$D/info")"\n${COUNTED.exec(redisMain)?.[0]}\ncounted`;
    expect(counting(run, /[\s\S]*/, { info })).toBe(counted);
  });

  it.each([
    ['all of it arrived', 'db0 60 30\ndb3 2 0', 'db0 60 30\ndb3 2 0', '0'],
    ['a key was dropped', 'db0 60 30', 'db0 59 30', '1'],
    ['a database is not there', 'db0 60 30\ndb3 2 0', 'db0 60 30', '2'],
    [
      'one has more than the other lacks',
      'db0 5 0\ndb1 5 0',
      'db0 9 0\ndb1 4 0',
      '1',
    ],
    ['some have ended there already', 'db0 60 30', 'db0 60 28', '2'],
  ])('says how many are missing when %s', (_what, had, has, missing) => {
    expect(
      counting(redisMain, MISSING, { had: `${had}\n`, has: `${has}\n` }),
    ).toBe(missing);
  });

  it('is not guessed when it does not answer', async () => {
    await expect(
      REDIS_COPY.look(source('Could not connect')),
    ).rejects.not.toBeInstanceOf(CopyRefused);
  });

  it('is given the password of the copy only, and none when it has none', () => {
    expect(REDIS_COPY.signIn(PASSWORDS)).toEqual({ 'to.password': "o'pw" });
    expect(REDIS_COPY.signIn(new Map())).toEqual({ 'to.password': '' });
  });

  it.each([
    ['FLUI_COPY_GAVE_WAY=stopping\nFLUI_COPY_CUT=yes', 'so the copy gave way'],
    ['FLUI_COPY_GAVE_WAY=memory\nFLUI_COPY_CUT=yes', 'running out of memory'],
    [
      'FLUI_COPY_GAVE_WAY=home\nFLUI_COPY_CUT=yes',
      'The server of the original was running out of memory',
    ],
    ['FLUI_COPY_CUT=yes', 'stopped answering'],
    ['FLUI_COPY_REFUSED=room', 'no room'],
    ['FLUI_COPY_REFUSED=full', 'ran out of memory'],
    ['FLUI_COPY_REFUSED=version 9.2.1 9.1.0', 'is older'],
    ['FLUI_COPY_REFUSED=modules', 'modules'],
    ['FLUI_COPY_REFUSED=cluster', 'one part of a cluster'],
    ['FLUI_COPY_REFUSED=disk', 'repl-diskless-sync'],
    ['FLUI_COPY_REFUSED=space', 'no room on its disk'],
    ['FLUI_COPY_REFUSED=evicted 12', 'dropped 12 keys'],
    ['FLUI_COPY_REFUSED=incomplete 1', '1 key of the original did not arrive'],
    ['FLUI_COPY_REFUSED=key 536870912', 'takes 512 MB in one piece at most'],
    [
      'FLUI_COPY_GAVE_WAY=memory\nFLUI_COPY_REFUSED=incomplete 4',
      'running out of memory',
    ],
  ])('says in plain words: %s', (log, words) => {
    expect(REDIS_COPY.whyNot(log)).toContain(words);
  });

  it.each([
    ['no longer answers', 'false', ''],
    [
      'is being stopped',
      "printf 'shutdown_in_milliseconds:9000\\nused_memory_rss:1\\ncurrent_cow_size:0\\n'",
      'FLUI_COPY_GAVE_WAY=stopping\n',
    ],
  ])('lets go of an original that %s', (_what, answer, said) => {
    const main = String(REDIS_COPY.files.main);
    const has = /^has\(\).*$/m.exec(main)?.[0];
    expect(has).toBeDefined();
    const setup = ['FLUI_LIMIT_BYTES=0', `from() { ${answer}; }`, has!];
    expect(watched(main, setup)).toBe(said);
  });

  it.each([
    ['the same server', 'one', 100, 0, 200, 0, ''],
    ['another, with room', 'two', 100, 0, 1000, 0, ''],
    ['the one of the copy, with room', 'three', 100, 0, 550, 0, ''],
    ['another, when the copy is there too', 'two', 100, 0, 550, 1, '700'],
    ['another, that has not twice what it holds', 'two', 300, 0, 600, 1, '700'],
    ['another, when it grew since Flui asked', 'two', 400, 200, 800, 1, '1000'],
  ])(
    'looks at the memory of the server of the original from %s',
    (what, on, rss, grew, free, refused, needs) => {
      const main = String(REDIS_COPY.files.main);
      const from = main.indexOf('ORIGINAL_MAY=0');
      const script = main.slice(from, main.indexOf('\nfi', from) + 3);
      const mib = (n: number) => n * 1024 ** 2;
      const said = shell(
        [
          `RSS=${mib(rss)} FLUI_ON=${on} FLUI_FROM_ON=one`,
          `FLUI_TO_ON=${what.includes('copy is there') ? 'one' : 'three'}`,
          `FLUI_FROM_RSS=${mib(rss - grew)} FLUI_FROM_FREE=${mib(free)}`,
          'refuse() { echo "$1"; }',
          script,
        ].join('\n'),
      ).split('\n')[0];
      expect(said.startsWith('server')).toBe(!!refused);
      if (needs) {
        expect(Number(said.split(' ')[1])).toBe(mib(Number(needs) - 16));
      }
    },
  );

  it.each([
    ['has room', 500, 100, ''],
    ['is about to have none', 500, 300, 'FLUI_COPY_GAVE_WAY=home\n'],
  ])(
    'lets go of an original without a limit when its server, another one, %s',
    (_what, rss, cow, said) => {
      const main = String(REDIS_COPY.files.main);
      const has = /^has\(\).*$/m.exec(main)?.[0];
      const mib = (n: number) => n * 1024 ** 2;
      const setup = [
        `FLUI_LIMIT_BYTES=0 ORIGINAL_MAY=${mib(1000)} ROUNDS=0`,
        `from() { printf 'used_memory_rss:${mib(rss)}\\ncurrent_cow_size:${mib(cow)}\\n'; if [ -e "$D/once" ]; then return 1; fi; touch "$D/once"; }`,
        has!,
      ];
      expect(watched(main, setup)).toBe(said);
    },
  );

  it('says how much was copied, and nothing of what', () => {
    const log = 'user:ada@acme.com\nFLUI_COPY_KEYS=1\nFLUI_COPY_BYTES=1048576';
    expect(REDIS_COPY.howMuch(log)).toBe('1 key, 1 MB.');
    expect(REDIS_COPY.howMuch('user:ada@acme.com')).toBe('');
    expect(REDIS_COPY.whyNot('ERR ada@acme.com')).toBeNull();
  });
});

describe('Garage', () => {
  it('lets go of an original that takes nobody new', () => {
    const main = String(GARAGE_COPY.files.main);
    const setup = ['FLUI_DB_HOST=x FLUI_DB_PORT=1', 'nc() { false; }'];
    expect(watched(main, setup)).toBe('');
  });

  const OWN = 'GKoriginal';
  const bucket = (name: string, keys: object[], more: object = {}) => ({
    id: `id-of-${name}`,
    globalAliases: [name],
    bytes: 1000,
    objects: 3,
    keys,
    ...more,
  });
  const reads = (accessKeyId: string, bucketLocalAliases: string[] = []) => ({
    accessKeyId,
    bucketLocalAliases,
    permissions: { read: true },
  });
  const source = (
    buckets: Array<ReturnType<typeof bucket>>,
    asked: string[][] = [],
  ): EngineSource => ({
    ask: async (command) => {
      asked.push(command);
      const [, , endpoint, payload] = command;
      if (endpoint === 'ListBuckets') return JSON.stringify(buckets);
      const { id } = JSON.parse(payload) as { id: string };
      return JSON.stringify(buckets.find((b) => b.id === id));
    },
    env: new Map([
      ['GARAGE_DEFAULT_ACCESS_KEY', OWN],
      ['GARAGE_DEFAULT_SECRET_KEY', 'secret'],
    ]),
    port: 3900,
  });

  it('only asks, and takes the buckets its known key reads', async () => {
    const asked: string[][] = [];
    const facts = await GARAGE_COPY.look(
      source(
        [
          bucket('default', [reads(OWN)]),
          bucket('media', [reads(OWN, ['media'])], { globalAliases: [] }),
          bucket('private', [reads('GKsomebody')]),
        ],
        asked,
      ),
    );
    // How much was copied is counted in the copy, never foretold.
    expect(facts.tells).toEqual({
      FLUI_BUCKETS: 'default media',
      FLUI_LEFT: 'private',
    });
    expect(facts.bytes).toBe(2000 + 6 * 4096);
    expect(codedWords(facts.noted).join('\n')).toMatch(
      /cannot read them: private\./,
    );
    expect(codedWords(facts.noted).join('\n')).toContain(
      '6 objects in 2 buckets',
    );
    expect(new Set(asked.map((c) => c[2]))).toEqual(
      new Set(['ListBuckets', 'GetBucketInfo']),
    );
  });

  it('says which buckets it left out when it was done, and is refused when it can read none', async () => {
    const log = 'FLUI_COPY_OBJECTS=6\nFLUI_COPY_BYTES=2000\nFLUI_COPY_LEFT=';
    expect(GARAGE_COPY.howMuch(log)).toBe('6 objects, 1 MB.');
    expect(GARAGE_COPY.howMuch(`${log}media, private`)).toBe(
      '6 objects, 1 MB. These buckets were not copied, because the access key Flui knows cannot read them: media, private.',
    );
    expect(String(GARAGE_COPY.files.main)).toContain(
      'echo "FLUI_COPY_LEFT=$FLUI_LEFT"',
    );
    const asked = GARAGE_COPY.look(
      source([bucket('private', [reads('GKsomebody')])]),
    );
    await expect(asked).rejects.toBeInstanceOf(CopyRefused);
    await expect(asked).rejects.toThrow(
      'can read none of its buckets: private',
    );
  });

  it('is refused when it could not end in time, with how long it would take', async () => {
    const many = (objects: number, bytes = 1000) =>
      GARAGE_COPY.look(
        source([bucket('default', [reads(OWN)], { objects, bytes })]),
      );
    await expect(many(1_000_000)).rejects.toBeInstanceOf(CopyRefused);
    await expect(many(1_000_000)).rejects.toThrow(
      /1,000,000 objects.*112 minutes.*within 30/,
    );
    await expect(many(10, 200 * 1024 ** 3)).rejects.toThrow('minutes');
    const [few, more] = [await many(1000), await many(200_000)];
    expect(more.memory.limits).toBeGreaterThan(few.memory.limits);
    expect(more.disk.requests).toBeGreaterThan(few.disk.requests);
  });

  const main = String(GARAGE_COPY.files.main);
  const object = (path: string, size = 3, md5 = 'aa', time = '2026-01-01') =>
    `${JSON.stringify({
      Path: path,
      Name: path.split('/').pop(),
      Size: size,
      ModTime: `${time}T00:00:00.000000000Z`,
      IsDir: false,
      Hashes: { md5 },
    })},\n`;
  const listed = (...objects: string[]) => {
    const [script] = /awk '\n {2}index[\s\S]*?\}'(?= \/tmp\/list)/.exec(main);
    const list = `[\n${objects.join('')}]\n`;
    return counting(`${script} "$D/list"`, /[\s\S]*/, { list });
  };
  const missing = (from: string[], to: string[]) =>
    counting(
      main,
      /awk -F '\\t' -v SINCE[\s\S]*?\/tmp\/from/,
      { from: listed(...from), to: listed(...to) },
      'SINCE=2026-06-01T00:00:00',
    );

  it.each([
    ['all of it is there', [object('a//b'), object('é"\\')], 0, 0],
    ['one is missing', [object('gone/x', 10)], 1, 0],
    ['one is another size', [object('a//b', 4)], 1, 0],
    ['one holds something else', [object('a//b', 3, 'bb')], 1, 0],
    ['it was written since', [object('new', 3, 'aa', '2026-07-01')], 0, 0],
    ['a name nobody can ask for', [object('x/．．/y')], 1, 1],
    ['a name with a line in it', [object('two\nlines\tand more')], 1, 0],
  ])('compares the copy when %s', (_what, from, left, odd) => {
    const said = missing(from, [object('a//b'), object('é"\\')]).split(' ');
    expect([Number(said[0]), Number(said[2])]).toEqual([left, odd]);
  });

  it('is refused when Flui has no key of it', async () => {
    const unknown = { ...source([]), env: new Map() };
    await expect(GARAGE_COPY.look(unknown)).rejects.toBeInstanceOf(CopyRefused);
    expect(GARAGE_COPY.signIn(new Map())).toBeNull();
  });

  it('runs with an image that has tools, because its own has none', () => {
    expect(GARAGE_COPY.image).toMatch(/^rclone\/rclone:.*@sha256:/);
    expect(
      engineCopyOf({ labels: {}, imageRef: 'postgres:17' } as never),
    ).toBeNull();
  });

  it.each([
    ['FLUI_COPY_AGAIN=5\nFLUI_COPY_CUT=yes', 'did not come back in time'],
    ['FLUI_COPY_REFUSED=room', 'no room'],
    ['FLUI_COPY_REFUSED=denied', 'no longer accepts'],
    ['FLUI_COPY_REFUSED=disk', 'no room on its disk'],
    ['FLUI_COPY_REFUSED=bucket media', '"media" is not in the original'],
    ['FLUI_COPY_REFUSED=names 2', '2 objects of the original cannot be'],
    ['FLUI_COPY_REFUSED=incomplete 3', '3 objects of the original did not'],
  ])('says in plain words: %s', (log, words) => {
    expect(GARAGE_COPY.whyNot(log)).toContain(words);
  });
});
