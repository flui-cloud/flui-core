jest.mock('@kubernetes/client-node', () => ({}));

import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContinuousBackupEngineRegistry } from './continuous-backup-engine.registry';
import { MariadbPitrService } from './mariadb-pitr.service';
import { readerProbeScript } from './mariadb-log-shipping.util';
import { listRepositoryScript } from './mariadb-pitr-scripts.util';

const UNRECOGNIZED =
  "ERROR: Could not find server version: Master reported unrecognized MariaDB version '12.3.4-MariaDB-ubu2404-log'.";
const NO_ANSWER =
  "ERROR: Failed on connect: Can't connect to server on '127.0.0.1' (115)";

interface Pod {
  logBin?: string | Error;
  /** What `mariadb-binlog` prints when it asks the server for its log. */
  reader?: string | Error;
  repository?: string | Error;
  scripts?: string[];
}

const now = Date.now();
const at = (minutesAgo: number) =>
  new Date(now - minutesAgo * 60_000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');

/** Runs the real probe against a stand-in for the client, as the pod would. */
function probe(reader: string): string {
  const bin = mkdtempSync(join(tmpdir(), 'probe-'));
  const put = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  put('mariadb', 'printf "binlog.000001\\t348\\nbinlog.000002\\t325\\n"');
  put('timeout', 'shift; exec "$@"');
  put(
    'mariadb-binlog',
    reader
      ? `echo ${JSON.stringify(reader)} >&2; exit 1`
      : '[ "${!#}" = binlog.000002 ]',
  );
  const run = spawnSync('bash', ['-c', readerProbeScript('127.0.0.1', 3306)], {
    encoding: 'utf-8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      MARIADB_ROOT_PASSWORD: 'rootpw',
    },
  });
  return run.stdout;
}

function service(pod: Pod) {
  const answer = (v: string | Error | undefined, fallback: string) => {
    if (v instanceof Error) throw v;
    return v ?? fallback;
  };
  const execInPod = jest.fn(async (...args: any[]) => {
    const script = Buffer.from(
      /echo (\S+) \|/.exec(args[4][2])![1],
      'base64',
    ).toString();
    pod.scripts?.push(script);
    if (script.includes('command -v "$t"')) return 'OK';
    if (script.includes('FLUI_FEATURES_READ')) return 'FLUI_FEATURES_READ';
    if (script.includes('@@log_bin')) return answer(pod.logBin, '1');
    if (script.includes('VERSION()')) return '12.3.4-MariaDB-ubu2404-log';
    if (script.includes('BASES=')) return answer(pod.repository, '');
    if (script.includes('SET GLOBAL')) return '';
    if (pod.reader instanceof Error) throw pod.reader;
    return probe(pod.reader ?? '');
  });
  const s: any = Object.create(MariadbPitrService.prototype);
  Object.assign(s, {
    engine: 'mariadb',
    logger: { log: jest.fn(), warn: jest.fn() },
    k8s: {
      execInPod,
      applyManifest: async () => undefined,
      listResourcesByLabel: async () => [
        {
          spec: {
            containers: [{ name: 'db' }, { name: 'flui-binlog-shipper' }],
          },
        },
      ],
    },
    shipping: new Map(),
    encryption: { decrypt: (v: string) => v },
    appRepo: {
      findOne: async () => ({
        id: 'app-1',
        clusterId: 'c1',
        k8sNamespace: 'ns',
        slug: 'db',
        env: [],
      }),
    },
    clusterRepo: { findOne: async () => ({ kubeconfigEncrypted: 'kc' }) },
  });
  return s as MariadbPitrService;
}

describe('whether the companion can follow this server', () => {
  it('refuses a server whose version it does not recognise', async () => {
    const refused = service({ reader: UNRECOGNIZED }).requireTooling('app-1');
    await expect(refused).rejects.toBeInstanceOf(BadRequestException);
    await expect(refused).rejects.toThrow(/12\.3\.4/);
  });

  it('asks the server, and never compares version numbers', async () => {
    await expect(service({}).requireTooling('app-1')).resolves.toBeUndefined();
  });

  it.each([
    ['the server did not answer the reader', NO_ANSWER],
    ['the companion could not be reached', new Error('websocket closed')],
  ])('does not refuse because %s', async (_when, reader) => {
    await expect(
      service({ reader }).requireTooling('app-1'),
    ).resolves.toBeUndefined();
  });
});

describe('which way of backing up is chosen', () => {
  const choose = async (pod: Pod) => {
    const dump = { engine: 'mariadb-dump', requireTooling: async () => {} };
    const other = (engine: string) => ({ engine }) as never;
    const registry = new ContinuousBackupEngineRegistry(
      other('postgres'),
      service(pod),
      other('postgres-dump'),
      dump as never,
      other('postgres-ha'),
    );
    return (await registry.chooseFor('mariadb', 'app-1')).engine;
  };

  it('is scheduled dumps when the companion cannot follow the server', async () => {
    expect(await choose({ reader: UNRECOGNIZED })).toBe('mariadb-dump');
  });

  it('stays continuous when the server is only out of reach for the companion', async () => {
    expect(await choose({ reader: NO_ANSWER })).toBe('mariadb');
  });

  it('is not made while the database does not answer', async () => {
    await expect(
      choose({ logBin: new Error('connection reset') }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('is scheduled dumps when the server keeps no log at all', async () => {
    expect(await choose({ logBin: '0' })).toBe('mariadb-dump');
  });
});

describe('what stops a continuous backup from being one', () => {
  const problem = (pod: Pod) => service(pod).logShippingProblem('app-1');
  const bases = (minutesAgo: number) =>
    `BASES=${at(minutesAgo)};base-1/binlog_info \n`;

  it('is a companion that cannot follow the server, said with what to do', async () => {
    const said = await problem({ reader: UNRECOGNIZED });
    expect(said).toContain('MariaDB 12.3.4');
    expect(said).toContain('Delete this backup and create it again');
    expect(said).not.toMatch(/binlog|shipper|container|pod/i);
  });

  it('is a repository where nothing followed the last full copy', async () => {
    const said = await problem({ repository: `${bases(60)}LOGS=` });
    expect(said).toMatch(/No change made after the last full copy/);
    // A new backup would be the same kind again: the companion can read it.
    expect(said).not.toContain('Delete this backup');
    expect(said).toContain('destination');
  });

  it('is nothing when the storage could not be read', async () => {
    expect(await problem({ repository: 'FLUI_LISTING_FAILED' })).toBeNull();
    expect(await problem({ repository: new Error('gone') })).toBeNull();
  });

  it('is nothing while the first changes are still on their way', async () => {
    expect(await problem({ repository: `${bases(2)}LOGS=` })).toBeNull();
  });

  it('is nothing when changes follow the copy, or when nobody can tell', async () => {
    expect(
      await problem({
        repository: `${bases(60)}LOGS=${at(1)};binlog.000004 `,
      }),
    ).toBeNull();
    expect(await problem({ reader: new Error('gone') })).toBeNull();
  });
});

describe('what a run does to the logs the server keeps', () => {
  const settings = async (reader: string | Error) => {
    const scripts: string[] = [];
    await service({ reader, scripts }).enable('app-1', {
      id: 'dest-1',
      bucket: 'b',
      endpoint: 'https://s3.example.com',
      region: 'eu',
      accessKeyEncrypted: 'ak',
      secretKeyEncrypted: 'sk',
    } as never);
    return scripts.find((s) => s.includes('SET GLOBAL'));
  };

  it('keeps them until they are copied', async () => {
    expect(await settings('')).toContain('binlog_expire_logs_seconds = 0"');
  });

  it('lets the server clear them when nothing can ever copy them', async () => {
    expect(await settings(UNRECOGNIZED)).toContain(
      'binlog_expire_logs_seconds = 864000"',
    );
  });

  it('keeps them when the companion only could not ask', async () => {
    expect(await settings(new Error('websocket closed'))).toContain(
      'binlog_expire_logs_seconds = 0"',
    );
  });
});

describe('reading what is in the backup storage', () => {
  const listing = (rclone: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'listing-'));
    writeFileSync(join(dir, 'config'), 'export FLUI_S3_REMOTE=flui:b/db\n');
    writeFileSync(join(dir, 'rclone'), `#!/bin/bash\n${rclone}\n`);
    chmodSync(join(dir, 'rclone'), 0o755);
    return spawnSync(
      'bash',
      [
        '-c',
        listRepositoryScript().replace(
          '/etc/flui/shipper/config',
          join(dir, 'config'),
        ),
      ],
      { encoding: 'utf-8', env: { PATH: `${dir}:${process.env.PATH}` } },
    ).stdout;
  };
  const info = (repository: string | Error) =>
    service({ repository }).info('app-1');

  it('reads copies and changes', async () => {
    const out = listing(
      'case "$*" in *base/*) echo "2026-12-01 03:00:00;base-1/binlog_info"; echo "2026-12-01 03:00:00;base-1/base.mbstream";; *) echo "2026-12-01 04:00:00;binlog.000001";; esac',
    );
    expect(await info(out)).toMatchObject({
      backupCount: 1,
      oldestRecoverable: '2026-12-01T03:00:00Z',
      newestRecoverable: '2026-12-01T04:00:00Z',
    });
  });

  it('is empty when nothing was ever written there', async () => {
    expect(await info(listing('exit 3'))).toMatchObject({ backupCount: 0 });
    expect(await info(listing('exit 0'))).toMatchObject({ backupCount: 0 });
  });

  it.each([
    ['the storage refused', () => listing('echo denied >&2; exit 1')],
    [
      'only the changes could not be read',
      () =>
        listing(
          'case "$*" in *base/*) echo "2026-12-01 03:00:00;base-1/binlog_info";; *) exit 1;; esac',
        ),
    ],
    ['the companion could not be reached', () => new Error('gone')],
  ])('is not taken for empty when %s', async (_what, repository) => {
    await expect(info(repository())).rejects.toThrow(/could not be read/);
  });
});
