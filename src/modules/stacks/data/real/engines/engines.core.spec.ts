import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATASTORES } from '../../../../data-capabilities/datastore-descriptors';
import { CLICKHOUSE } from './clickhouse.core';
import {
  CopyEngine,
  byScripts,
  lookScriptOf,
  notOlder,
  notesIn,
  whyEngineStopped,
} from './copy-engine.core';
import { anonymizedIn, engineCopyOf, uncovered } from './engines.core';
import { FERRETDB } from './ferretdb.core';
import { MEILISEARCH, keysInCopy } from './meilisearch.core';
import { OPENSEARCH } from './opensearch.core';
import { codedWords } from '../../../testing/copy-note-words';

const ENGINES: [string, CopyEngine][] = [
  ['FerretDB', FERRETDB],
  ['Meilisearch', MEILISEARCH],
  ['ClickHouse', CLICKHOUSE],
  ['OpenSearch', OPENSEARCH],
];
const PASSWORD = "s3cr'et";
const filesOf = (engine: CopyEngine) => ({
  ...byScripts(engine).files,
  ...byScripts(engine).signIn({
    get: (name: string) => (/PASSWORD|KEY/.test(name) ? PASSWORD : 'u'),
  } as never),
});
const run = (script: string, input = ''): string => {
  try {
    return execFileSync('sh', ['-c', script], { input }).toString();
  } catch (error) {
    return `${error.stdout}exit ${error.status}`;
  }
};

describe.each(ENGINES)('what copies %s', (_name, engine) => {
  it('is made of scripts its image can run', () => {
    const { copy, main } = filesOf(engine);
    for (const script of [copy, main, lookScriptOf(engine)]) {
      execFileSync(engine.shell, ['-n'], { input: String(script) });
    }
  });

  it('has the password of the copy in one file, and nowhere else', () => {
    const { 'to.password': password, ...rest } = filesOf(engine);
    expect(password).toBe(PASSWORD);
    expect(Object.values(rest).join('\n')).not.toContain(PASSWORD);
  });

  it('looks at the original without knowing of any copy', () => {
    expect(lookScriptOf(engine)).not.toMatch(/FLUI_TO_|to\.password/);
  });

  it('does not sign in to a copy it has no password for', () => {
    expect(engine.signIn(() => undefined)).toBeNull();
  });

  it('says beforehand what is left out', () => {
    expect(codedWords(engine.noted).join(' ')).toMatch(/not/);
  });
});

it('is written in Python that can be read, where it is Python', () => {
  const at = mkdtempSync(join(tmpdir(), 'flui-'));
  try {
    writeFileSync(join(at, 'copy.py'), OPENSEARCH.files['copy.py']);
    const look = /<< 'FLUI_LOOK'\n([\s\S]*)\nFLUI_LOOK/.exec(OPENSEARCH.look);
    writeFileSync(join(at, 'look.py'), look[1]);
    for (const file of ['copy.py', 'look.py']) {
      execFileSync('python3', [
        '-c',
        'import ast, sys; ast.parse(open(sys.argv[1]).read())',
        join(at, file),
      ]);
    }
  } finally {
    rmSync(at, { recursive: true });
  }
});

describe('what the job prints', () => {
  const printed = (script: string) => {
    const at = mkdtempSync(join(tmpdir(), 'flui-'));
    try {
      writeFileSync(join(at, 'copy'), script);
      const main = String(filesOf(MEILISEARCH).main);
      return run(main.replace(/\S+\/copy 2>&1/, `${at}/copy 2>&1`));
    } finally {
      rmSync(at, { recursive: true });
    }
  };

  it('is what the copy says on purpose, and never what a program answered', () => {
    const said = printed(
      'echo FLUI_COPY_TABLES=2\necho "row: jane@acme.com" >&2\necho FLUI_COPY_DONE=yes\n',
    );
    expect(said).toBe('FLUI_COPY_TABLES=2\nFLUI_COPY_DONE=yes\n');
  });

  it('ends as the copy ended, and says when there was no room', () => {
    expect(printed('echo "write: No space left on device"; exit 5\n')).toBe(
      'FLUI_COPY_REFUSED=room\nexit 5',
    );
  });
});

it.each([
  ['1.59.0', '1.59.0', ''],
  ['1.9.0', '1.59.0', ''],
  ['1.59.0', '1.9.0', 'FLUI_COPY_REFUSED=version 1.59.0 1.9.0\nexit 4'],
])('a copy of %s in %s', (from, to, said) => {
  const script = [
    'refuse() { echo "FLUI_COPY_REFUSED=$1"; exit 4; }',
    `A=${from}; B=${to}`,
    notOlder('A', 'B'),
  ];
  expect(run(script.join('\n'))).toBe(said);
});

describe('why it stopped', () => {
  it.each([
    ['REFUSED=changing orders', '"orders" kept being written to'],
    ['REFUSED=outside shop.mirror', '"shop.mirror" uses another server'],
    ['REFUSED=unsupported A dictionary', 'A dictionary cannot be copied'],
    ['FAILED=stuck', 'its volume is full'],
    ['FAILED=gone', 'stopped answering'],
    ['FAILED=lost orders', 'Not all of "orders" reached the copy'],
    ['FAILED=other', 'Both databases answer now'],
    ['REFUSED=password', 'does not accept the password'],
    ['REFUSED=denied', 'The account Flui reads the original with'],
    ['REFUSED=slow 40', 'would take about 40 minutes'],
    ['FAILED=busy', 'The original kept refusing to be read'],
    ['FAILED=source', 'The original answered with an error'],
    ['FAILED=locked', 'was being changed'],
  ])('is told for %s', (line, why) => {
    expect(
      whyEngineStopped(`FLUI_COPY_TABLES=1\nFLUI_COPY_${line}\n`),
    ).toContain(why);
  });

  it('is left to what tells it for every database, where it is not one of these', () => {
    for (const log of [
      '',
      'FLUI_COPY_REFUSED=room',
      'FLUI_COPY_FAILED=gone\nFLUI_COPY_GAVE_WAY=yes',
    ]) {
      expect(whyEngineStopped(log)).toBeNull();
    }
  });
});

it('says what the look found that will not be copied, and nothing else it printed', () => {
  expect(
    codedWords(
      notesIn(
        'FLUI_COPY_NOTE=dotted .orders, .people\nFLUI_COPY_NOTE=else x\nFLUI_COPY_TABLES=1',
      ),
    ),
  ).toEqual([expect.stringMatching(/^\.orders, \.people is not copied/)]);
  expect(notesIn('FLUI_COPY_TABLES=1')).toEqual([]);
});

it('names a few of those it could not estimate, and counts the others', () => {
  const of = (many: number) =>
    codedWords(
      notesIn(
        `FLUI_COPY_NOTE=unmeasured ${Array.from({ length: many }, (_, i) => `i${i}`).join(', ')}`,
      ),
    );
  expect(of(5)).toEqual([
    expect.stringMatching(/^How long i0, i1, i2, i3, i4 takes to read/),
  ]);
  expect(of(100)).toEqual([
    expect.stringMatching(
      /^How long i0, i1, i2, i3, i4 and 95 more takes to read/,
    ),
  ]);
});

describe('which engine an application is copied with', () => {
  const as = (imageRef: string) =>
    engineCopyOf({ imageRef, volumes: [{}] } as never);
  it('is known from what it runs', () => {
    const { files } = as('ghcr.io/ferretdb/postgres-documentdb:17-0.107.0');
    expect(files).toEqual(byScripts(FERRETDB).files);
    expect(as('postgres:17')).toBeNull();
    expect(as('ghcr.io/acme/api:1')).toMatchObject({ onlyStopped: true });
    expect(
      engineCopyOf({ imageRef: 'ghcr.io/acme/api:1' } as never),
    ).toBeNull();
  });

  it('is one for each datastore copied by reading it, and only for those that can be', () => {
    const { documentdb, meilisearch, clickhouse, opensearch } = DATASTORES;
    for (const { modes } of [documentdb, meilisearch, clickhouse, opensearch]) {
      expect(modes.live_clone.same_cluster.implementation).toBe('complete');
    }
  });
});

describe('a step that is said to make a copied database anonymous', () => {
  const covered = (ref: string, labels: Record<string, string>) => {
    const snapshot = {
      components: [
        {
          applicationId: 'db',
          label: 'db',
          image: { ref },
          configuration: {
            name: 'db',
            labels,
            volumes: [{ name: 'data', mountPath: '/data', size: '1Gi' }],
          },
        },
        {
          applicationId: 'api',
          label: 'api',
          image: { ref: 'ghcr.io/acme/api:1' },
          configuration: { name: 'api' },
        },
      ],
    } as never;
    const step = {
      name: 'anonymize',
      run: 'npm run anonymize',
      on: ['restored'],
      anonymizes: true,
      required: true,
      verify: { service: 'db', sql: 'select 1', expect: '1' },
    };
    const plans = new Map([['api', { steps: [step] }]]) as never;
    return {
      steps: [...anonymizedIn(snapshot, plans).keys()],
      bare: uncovered(snapshot, plans, [
        (snapshot as { components: never[] }).components[0],
      ]),
    };
  };
  it.each([
    ['getmeili/meilisearch:v1.59.0', { 'flui.cloud/db-engine': 'meilisearch' }],
    [
      'clickhouse/clickhouse-server:26.8',
      { 'flui.cloud/catalog-app': 'clickhouse' },
    ],
    [
      'opensearchproject/opensearch:3',
      { 'flui.cloud/db-engine': 'opensearch' },
    ],
  ])('does not count for %s', (ref, labels) => {
    const { steps, bare } = covered(ref, labels as never);
    expect(steps).toEqual([]);
    expect(bare.map((c) => c.label)).toEqual(['db']);
  });

  it('counts for FerretDB', () => {
    const { steps, bare } = covered(
      'ghcr.io/ferretdb/postgres-documentdb:17-0.107.0',
      { 'flui.cloud/db-engine': 'postgres' },
    );
    expect(steps).toEqual(['db']);
    expect(bare).toEqual([]);
  });
});

describe('the keys of Meilisearch', () => {
  const ID = '6062abda-a5aa-4414-ac91-ecd7944c0f8d';
  it('are, in the copy, those worked out from its own key', () => {
    const keys = keysInCopy([ID], { original: 'masterKey', copy: 'another' });
    const [[old, now]] = [...keys];
    expect(old).toMatch(/^[0-9a-f]{64}$/);
    expect(now).toMatch(/^[0-9a-f]{64}$/);
    expect(now).not.toBe(old);
    expect(keysInCopy([ID], { original: 'another', copy: 'x' }).has(now)).toBe(
      true,
    );
  });
});
