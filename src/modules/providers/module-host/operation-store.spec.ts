import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ProviderOperations1790000000120 } from '../../../migrations/1790000000120-ProviderOperations';
import { StepResult } from './contract.generated';
import { DatabaseOperationStore } from './database-operation-store';
import { FileOperationStore, putOnce } from './file-operation-store';
import { ModuleCallError } from './module-error';
import {
  OperationFailedError,
  OperationRecord,
  OperationRunner,
  OperationStore,
  OperationTakenOverError,
} from './operation-runner';
import { ProviderInstallationEntity } from './provider-installation.entity';
import { installationIn } from './provider-modules.module';
import { ProviderOperationEntity } from './provider-operation.entity';

jest.mock('node:fs/promises', () => ({
  ...jest.requireActual('node:fs/promises'),
}));

/** An empty Postgres made for this test, never one in use. */
const DATABASE_URL = process.env.FLUI_THROWAWAY_DATABASE_URL;

const cipher = {
  seal: (text: string) => Buffer.from(text).toString('base64'),
  open: (sealed: string) => Buffer.from(sealed, 'base64').toString(),
};

const record = (over: Partial<OperationRecord> = {}): OperationRecord => ({
  key: `node-${randomUUID()}`,
  installation: 'here',
  provider: 'fake',
  accountFingerprint: 'fake:1',
  method: 'servers.create',
  params: {} as never,
  step: 1,
  attempt: 0,
  resources: [],
  state: 'running',
  ...over,
});

const start = (key: string) => {
  const { step, attempt, resources, state, ...rest } = record({ key });
  return { ...rest, params: { script: 'secret' } as never };
};

const server = { type: 'server', id: 's-1', role: 'main' } as never;
const running: StepResult = {
  state: 'running',
  resources: [server],
  bookmark: { by: '1', format: 1, data: {} },
} as never;
const done = { state: 'done', resources: [server], value: {} } as never;
const failed = {
  state: 'failed',
  resources: [server],
  error: { code: 'capacity', message: 'No room.' },
} as never;

const moduleThat = (...answers: (StepResult | Error)[]) => {
  const step = jest.fn(async (..._: unknown[]) => {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { step, seen: () => step.mock.calls.map((c) => c[3] as never) };
};

const run = (module: object, store: OperationStore, key: string) =>
  new OperationRunner(module as never, store).run(start(key), {} as never, {
    sleep: async () => undefined,
    maxAttempts: 2,
  });

function behavesAsAStore(store: () => OperationStore) {
  it('keeps what is there when the same operation is created twice', async () => {
    const one = record();
    expect(await store().create(one)).toBe(true);
    expect(await store().create({ ...one, provider: 'other' })).toBe(false);
    expect((await store().load(one.key, one.method))?.provider).toBe('fake');
  });

  it('refuses to write over a position that has moved', async () => {
    const one = record();
    const by = randomUUID();
    await store().create(one);
    const next = { ...one, attempt: 1, driver: by };
    expect(await store().replace(next, { step: 1, attempt: 0, by })).toBe(true);
    expect(await store().replace(next, { step: 1, attempt: 0, by })).toBe(
      false,
    );
  });

  it('forgets', async () => {
    const one = record();
    await store().create(one);
    await store().forget(one.key, one.method);
    expect(await store().load(one.key, one.method)).toBeUndefined();
  });

  it('drops the parameters at the end', async () => {
    const { key } = record();
    await run(moduleThat(running, done), store(), key);
    const kept = await store().load(key, 'servers.create');
    expect(kept).toMatchObject({ state: 'done', resources: [server] });
    expect(JSON.stringify(kept)).not.toContain('secret');
    expect(kept?.driver).toBeUndefined();
  });

  it('runs again what is asked again, with what it had made', async () => {
    const { key } = record();
    await run(moduleThat(done), store(), key);
    const module = moduleThat(done);
    await run(module, store(), key);
    expect(module.seen()).toEqual([
      expect.objectContaining({ attempt: 2, resources: [server] }),
    ]);
  });

  it.each([
    [{}],
    [null],
    [{ state: 'done' }],
    [{ state: 'odd', resources: [] }],
  ])('keeps what it had when the module answers %j', async (odd) => {
    const { key } = record();
    const failure = await run(
      moduleThat(running, odd as never),
      store(),
      key,
    ).catch((e: OperationFailedError) => e);
    expect(failure).toBeInstanceOf(OperationFailedError);
    expect(JSON.stringify(failure)).not.toContain('secret');
    expect(await store().load(key, 'servers.create')).toMatchObject({
      state: 'running',
      step: 2,
      resources: [server],
    });
  });

  it('starts from nothing in another account once the first is done', async () => {
    const { key } = record();
    await run(moduleThat(done), store(), key);
    const module = moduleThat(done);
    await new OperationRunner(module as never, store()).run(
      { ...start(key), accountFingerprint: 'other' },
      {} as never,
    );
    expect(module.step.mock.calls[0][3]).toMatchObject({ resources: [] });
  });

  it('starts again in another account when the first had nothing yet, and says so', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const one = record();
    await store().create(one);
    const module = moduleThat(done);
    await new OperationRunner(module as never, store()).run(
      { ...start(one.key), accountFingerprint: 'other' },
      {} as never,
    );
    expect(module.seen()).toEqual([expect.objectContaining({ resources: [] })]);
    expect(warn.mock.calls[0][0]).toMatch(/another account at fake/);
    expect(await store().load(one.key, one.method)).toMatchObject({
      accountFingerprint: 'other',
      before: [],
    });
    warn.mockRestore();
  });

  it('remembers what was finished before, through every failed run after it', async () => {
    const { key } = record();
    const other = { type: 'server', id: 's-2', role: 'main' } as never;
    await run(moduleThat(done), store(), key);
    const failures = [];
    for (let i = 0; i < 2; i++) {
      failures.push(
        await run(
          moduleThat({ ...(failed as object), resources: [other] } as never),
          store(),
          key,
        ).catch((e: OperationFailedError) => e),
      );
    }
    const [first, second] = failures as OperationFailedError[];
    expect(first).toMatchObject({ before: [server], resources: [other] });
    expect(second).toMatchObject({ before: [server], resources: [other] });
    expect(second.startedAt).toBe(first.startedAt);
  });

  it('gives up when it only waits and fails, over and over', async () => {
    const { key } = record();
    const odd = () =>
      new ModuleCallError({
        code: 'unavailable',
        message: 'Later.',
        retryable: true,
      });
    const waiting = { ...running, retryAfterMs: 1 };
    const module = moduleThat(
      ...Array.from({ length: 40 }, (_, i) => (i % 2 ? waiting : odd())),
    );
    await expect(run(module, store(), key)).rejects.toThrow('Later.');
    expect(module.step).toHaveBeenCalledTimes(15);
  });

  it('goes on with new choices only while nothing was made', async () => {
    const other = { script: 'another' } as never;
    const keys = [randomUUID(), randomUUID()];
    await store().create(record({ key: keys[0], params: { a: 1 } as never }));
    await store().create(
      record({
        key: keys[1],
        params: { a: 1 } as never,
        resources: [server],
      }),
    );
    const sent = [];
    for (const key of keys) {
      const module = moduleThat(done);
      await new OperationRunner(module as never, store()).run(
        { ...start(key), params: other },
        {} as never,
      );
      sent.push(module.step.mock.calls[0][2]);
    }
    expect(sent).toEqual([other, { a: 1 }]);
  });

  it('does not go on with another account', async () => {
    const { key } = record();
    await expect(run(moduleThat(failed), store(), key)).rejects.toThrow();
    const module = moduleThat(done);
    await expect(
      new OperationRunner(module as never, store()).run(
        { ...start(key), accountFingerprint: 'other' },
        {} as never,
      ),
    ).rejects.toThrow(/different account/);
    expect(module.step).not.toHaveBeenCalled();
  });

  it('tries a failed operation again with what it had made', async () => {
    const { key } = record();
    await expect(run(moduleThat(failed), store(), key)).rejects.toThrow(
      'No room.',
    );
    const module = moduleThat(done);
    await run(module, store(), key);
    expect(module.seen()).toEqual([
      expect.objectContaining({
        attempt: 2,
        resources: [server],
        bookmark: undefined,
      }),
    ]);
  });

  it('lets another run go on at once after giving up', async () => {
    const { key } = record();
    const lost = () =>
      new ModuleCallError({
        code: 'unavailable',
        message: 'Later.',
        retryable: true,
      });
    await expect(
      run(moduleThat(running, lost(), lost()), store(), key),
    ).rejects.toThrow(OperationFailedError);
    const module = moduleThat(done);
    await run(module, store(), key);
    expect(module.seen()).toEqual([
      expect.objectContaining({ step: 2, attempt: 3, resources: [server] }),
    ]);
  });
}

describe('FileOperationStore', () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'flui-journal-'));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  behavesAsAStore(() => new FileOperationStore(folder, cipher));

  it('lets one of two writers through', async () => {
    const one = record();
    const at = { step: 1, attempt: 0, by: '' };
    await new FileOperationStore(folder, cipher).create(one);
    const wrote = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        new FileOperationStore(folder, cipher).replace(
          { ...one, attempt: 1, provider: `run-${i}` },
          at,
        ),
      ),
    );
    expect(wrote.filter(Boolean)).toHaveLength(1);
    expect(await readdir(folder)).toHaveLength(1);
  });

  it('does not wait for a run that was cut off while writing', async () => {
    const store = new FileOperationStore(folder, cipher);
    const one = record();
    await store.create(one);
    const lock = join(folder, `${(await readdir(folder))[0]}.lock`);
    await writeFile(lock, '');
    const long = new Date(Date.now() - 60_000);
    await utimes(lock, long, long);
    expect(
      await store.replace(
        { ...one, attempt: 1 },
        { step: 1, attempt: 0, by: '' },
      ),
    ).toBe(true);
    expect(await readdir(folder)).toHaveLength(1);
  });

  it('works on a disk without links', async () => {
    const link = jest
      .spyOn(fs, 'link')
      .mockRejectedValue(Object.assign(new Error('no'), { code: 'EPERM' }));
    const [draft, path] = ['draft', 'path'].map((name) => join(folder, name));
    await writeFile(draft, 'one');
    expect(await putOnce(draft, path)).toBe(true);
    expect(await putOnce(draft, path)).toBe(false);
    expect(link).toHaveBeenCalledTimes(2);
    link.mockRestore();
  });

  it('leaves no drafts behind', async () => {
    const store = new FileOperationStore(folder, cipher);
    const one = record();
    await store.create(one);
    await store.create(one);
    expect(await readdir(folder)).toHaveLength(1);
  });
});

(DATABASE_URL ? describe : describe.skip)('DatabaseOperationStore', () => {
  let db: DataSource;
  const store = () =>
    new DatabaseOperationStore(
      db.getRepository(ProviderOperationEntity),
      cipher,
    );

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url: DATABASE_URL,
      entities: [ProviderOperationEntity, ProviderInstallationEntity],
      migrations: [ProviderOperations1790000000120],
      extra: { max: 1 },
    }).initialize();
    await db.runMigrations();
  });
  afterAll(async () => {
    await db?.undoLastMigration();
    await db?.destroy();
  });

  behavesAsAStore(store);

  it('matches the entity', async () => {
    const { upQueries } = await db.driver.createSchemaBuilder().log();
    expect(upQueries.map((q) => q.query)).toEqual([]);
  });

  it('names the installation once', async () => {
    const rows = db.getRepository(ProviderInstallationEntity);
    const names = await Promise.all([
      installationIn(rows),
      installationIn(rows),
    ]);
    expect(names[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(names[1]).toBe(names[0]);
  });

  it('keeps a second driver out until the first one has been silent too long', async () => {
    const one = record();
    const [first, second] = [randomUUID(), randomUUID()];
    await store().create(one);
    const held = { ...one, attempt: 1, driver: first };
    await store().replace(held, { step: 1, attempt: 0, by: first });
    const taken = { ...one, attempt: 2, driver: second };
    const at = { step: 1, attempt: 1, by: second };

    expect(await store().replace(taken, at)).toBe(false);
    await expect(run(moduleThat(), store(), one.key)).rejects.toThrow(
      OperationTakenOverError,
    );

    await db.query(
      `UPDATE "provider_operations" SET "drivenUntil" = now() - interval '1 second' WHERE "key" = $1`,
      [one.key],
    );
    expect(await store().replace(taken, at)).toBe(true);
    expect(
      await store().replace(held, { step: 1, attempt: 1, by: first }),
    ).toBe(false);
  });
});
