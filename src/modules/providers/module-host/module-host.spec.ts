import { spawn, ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Connection, CreateServerParams } from './contract.generated';
import { FileOperationStore, RecordCipher } from './file-operation-store';
import { ModuleProcess } from './module-process';
import {
  OperationFailedError,
  OperationRunner,
  OperationTakenOverError,
} from './operation-runner';

/**
 * Runs against the real module of the simulated provider. Build both with
 * `scripts/build-fake.sh` in flui-infra and point FLUI_FAKE_MODULE_DIR at them.
 */
const DIR = process.env.FLUI_FAKE_MODULE_DIR ?? '';
const usable = DIR && existsSync(join(DIR, 'fakecloud'));
const live = usable ? describe : describe.skip;

const TOKEN = 'fake-token-0123456789';
const cipher: RecordCipher = {
  seal: (text) => Buffer.from(text).toString('base64'),
  open: (sealed) => Buffer.from(sealed, 'base64').toString(),
};

const server: CreateServerParams = {
  name: 'node-1',
  machine: 'small',
  location: 'nowhere-1',
  image: { os: 'ubuntu', version: '24.04' },
  sshKeys: [],
  bootstrap: { script: '#!/bin/bash\nSECRET=in-the-script\n' },
  volumes: [{ role: 'shared', name: 'node-1-shared', sizeGb: 20 }],
};

live('module host', () => {
  let cloud: ChildProcess;
  let url: string;
  let folder: string;
  let module: ModuleProcess;
  let connection: Connection;
  let store: FileOperationStore;

  let started: ModuleProcess[] = [];
  const start = (idleMs?: number) => {
    const made = new ModuleProcess({
      provider: 'fake',
      path: join(DIR, 'flui-provider-fake'),
      idleMs,
    });
    started.push(made);
    return made;
  };
  const faults = (body: object) =>
    fetch(`${url}/_faults`, { method: 'POST', body: JSON.stringify(body) });
  const state = async () =>
    (await (await fetch(`${url}/_state`)).json()) as {
      objects: { id: string; kind: string }[];
      writes: number;
    };
  const creation = {
    key: 'cluster-1.node-1',
    installation: 'installation-a',
    provider: 'fake',
    method: 'servers.create' as const,
    params: server,
    accountFingerprint: 'fake:acct-1',
  };
  const quick = {
    sleep: (ms: number) =>
      new Promise<void>((r) => setTimeout(r, Math.min(ms, 50))),
  };

  beforeEach(async () => {
    cloud = spawn(join(DIR, 'fakecloud'), {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    url = await new Promise((resolve) =>
      cloud.stdout?.once('data', (d: Buffer) => resolve(d.toString().trim())),
    );
    folder = await mkdtemp(join(tmpdir(), 'flui-ops-'));
    store = new FileOperationStore(join(folder, 'operations'), cipher);
    module = start();
    connection = {
      id: 'c',
      secrets: { token: TOKEN },
      settings: { endpoint: url },
    };
  });

  afterEach(async () => {
    await Promise.all(started.map((m) => m.close()));
    started = [];
    cloud.kill('SIGKILL');
    await rm(folder, { recursive: true, force: true });
  });

  it('checks a connection and says why one is refused', async () => {
    const report = await module.call('connection.check', connection, {});
    expect(report.account.fingerprint).toBe('fake:acct-1');
    await expect(
      module.call(
        'connection.check',
        { ...connection, secrets: { token: 'wrong-token' } },
        {},
      ),
    ).rejects.toMatchObject({ code: 'invalid_credentials', retryable: false });
  });

  it('starts again after the module ends', async () => {
    await module.call('connection.check', connection, {});
    await module.close();
    await expect(
      module.call('connection.check', connection, {}),
    ).resolves.toBeDefined();
  });

  it('ends an idle module and answers the next call', async () => {
    const idle = start(30);
    await idle.call('connection.check', connection, {});
    await new Promise((r) => setTimeout(r, 200));
    expect((idle as unknown as { child?: unknown }).child).toBeUndefined();
    await expect(
      idle.call('connection.check', connection, {}),
    ).resolves.toBeDefined();
  });

  it('fails every open call when the module dies', async () => {
    await faults({ hangAtWrite: 1 });
    const lost = module.call('sshKeys.ensure', connection, {
      name: 'k',
      publicKey: 'ssh-ed25519 AAAA',
    });
    while ((await state()).writes < 1)
      await new Promise((r) => setTimeout(r, 5));
    (module as unknown as { child: ChildProcess }).child.kill('SIGKILL');
    await expect(lost).rejects.toMatchObject({
      code: 'module_ended',
      retryable: true,
    });
  });

  it('creates a server and its volume, and keeps nothing readable in the journal', async () => {
    const said: string[] = [];
    const made = await new OperationRunner(module, store).run(
      creation,
      connection,
      {
        ...quick,
        onProgress: (text) => said.push(text),
      },
    );
    expect(made.value).toMatchObject({ name: 'node-1', status: 'running' });
    expect(made.value.volumes[0].device).toContain('/dev/disk/by-id/');
    expect(made.resources.map((r) => r.type)).toEqual(['server', 'volume']);

    const files = await readdir(join(folder, 'operations'));
    expect(files).toHaveLength(1);
    const path = join(folder, 'operations', files[0]);
    expect(await readFile(path, 'utf8')).not.toContain('in-the-script');
    if (process.platform !== 'win32') {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
  });

  it.each([1, 2])(
    'goes on after everything is lost at change %i, without a second server',
    async (n) => {
      await faults({ hangAtWrite: n, visibleAfterMs: 150 });
      const first = new OperationRunner(module, store)
        .run(creation, connection, { ...quick, maxAttempts: 1 })
        .catch((e: Error) => e);
      while ((await state()).writes < n)
        await new Promise((r) => setTimeout(r, 5));
      (module as unknown as { child: ChildProcess }).child.kill('SIGKILL');
      expect(await first).toBeInstanceOf(OperationFailedError);

      const again = new FileOperationStore(join(folder, 'operations'), cipher);
      const made = await new OperationRunner(start(), again).run(
        creation,
        connection,
        quick,
      );
      expect(made.value.status).toBe('running');
      expect((await state()).objects.map((o) => o.kind).sort()).toEqual([
        'servers',
        'volumes',
      ]);
    },
  );

  it('lets only one of two drivers go on', async () => {
    const other = start();
    const results = await Promise.allSettled([
      new OperationRunner(module, store).run(creation, connection, quick),
      (async () => {
        while (!(await store.load(creation.key, 'servers.create')))
          await new Promise((r) => setTimeout(r, 1));
        return new OperationRunner(other, store).run(
          creation,
          connection,
          quick,
        );
      })(),
    ]);
    const refused = results.filter((r) => r.status === 'rejected');
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    for (const r of refused) {
      expect(r.reason).toBeInstanceOf(OperationTakenOverError);
    }
    expect((await state()).objects.map((o) => o.kind).sort()).toEqual([
      'servers',
      'volumes',
    ]);
  });

  it('refuses to go on with another account', async () => {
    await faults({ hangAtWrite: 2 });
    const first = new OperationRunner(module, store)
      .run(creation, connection, { ...quick, maxAttempts: 1 })
      .catch(() => undefined);
    while ((await state()).writes < 2)
      await new Promise((r) => setTimeout(r, 5));
    (module as unknown as { child: ChildProcess }).child.kill('SIGKILL');
    await first;
    await expect(
      new OperationRunner(start(), store).run(
        { ...creation, accountFingerprint: 'fake:acct-2' },
        connection,
        quick,
      ),
    ).rejects.toThrow(/different account/);
  });

  it('says why a server could not be made and what is left', async () => {
    await faults({ noRoomFor: 'small' });
    const failure = await new OperationRunner(module, store)
      .run(creation, connection, quick)
      .catch((e: OperationFailedError) => e);
    expect(failure).toMatchObject({
      cause: { code: 'capacity' },
      state: 'failed',
      resources: [],
    });
  });
});

describe('ModuleProcess', () => {
  it('says so when the module cannot be started', async () => {
    const missing = new ModuleProcess({
      provider: 'fake',
      path: '/nowhere/flui-provider-fake',
    });
    await expect(missing.hello()).rejects.toMatchObject({
      code: 'module_unusable',
    });
  });
});
