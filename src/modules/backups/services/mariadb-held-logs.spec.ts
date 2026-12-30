jest.mock('@kubernetes/client-node', () => ({}));

import { configurationOf } from '../../applications/services/revision-configuration.core';
import {
  LOGS_FILLING_SCRIPT,
  logsFillingProblem,
} from './mariadb-log-shipping.util';
import { MariadbPitrService } from './mariadb-pitr.service';
import { holdLogs, ownLogLimit, releaseLogs } from '../utils/held-logs.util';
import { spawnSync } from 'node:child_process';
import { listRepositoryScript } from './mariadb-pitr-scripts.util';

const CONTENT = [
  '[mariadb]',
  'log_bin = /var/lib/mysql/binlog',
  'max_binlog_size = 64M',
  'max_binlog_total_size = 1G',
  'binlog_expire_logs_seconds = 864000',
  '',
].join('\n');
const PATH = '/etc/mysql/conf.d/flui.cnf';

/** What the server reads: comments aside, the last value of each option. */
const read = (content: string) =>
  Object.fromEntries(
    content
      .split('\n')
      .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
      .map((l) => l.split('=').map((p) => p.trim())),
  );

describe('the limits a database puts on its own change log', () => {
  it('are lifted in its configuration, and come back as they were', () => {
    const held = holdLogs(CONTENT);
    expect(read(held)).toEqual({
      ...read(CONTENT),
      max_binlog_total_size: '0',
      binlog_expire_logs_seconds: '0',
    });
    expect(holdLogs(held)).toBe(held);
    expect(releaseLogs(held)).toBe(CONTENT);
    expect(releaseLogs(CONTENT)).toBe(CONTENT);
  });

  it('are left alone in a file that keeps no change log', () => {
    const other = 'max_binlog_total_size = 1G\n';
    expect(holdLogs(other)).toBe(other);
  });

  it('are read from what the configuration says without a backup', () => {
    const files = (content: string) => [{ path: PATH, content }];
    expect(ownLogLimit(files(holdLogs(CONTENT)))).toBe('1G');
    expect(ownLogLimit(files(CONTENT))).toBe('1G');
    expect(ownLogLimit(files('[mariadb]\nlog_bin = x\n'))).toBeNull();
    expect(ownLogLimit(null)).toBeNull();
  });

  it('are never recorded as lifted: neither a version nor a copy has the backup', () => {
    const app: any = {
      configFiles: [{ path: PATH, content: holdLogs(CONTENT) }],
    };
    expect(configurationOf(app).configFiles).toEqual([
      { path: PATH, content: CONTENT },
    ]);
  });
});

function world({ unreadable = false } = {}) {
  const app: any = {
    id: 'app-1',
    slug: 'nextcloud-db',
    clusterId: 'c1',
    k8sNamespace: 'ns',
    env: [],
    configFiles: [
      { path: '/etc/other.cnf', content: 'x' },
      { path: PATH, content: CONTENT },
    ],
  };
  const ran: string[] = [];
  const events: string[] = [];
  const s: any = Object.create(MariadbPitrService.prototype);
  Object.assign(s, {
    logger: { log: jest.fn(), warn: jest.fn() },
    shipping: new Map(),
    encryption: { decrypt: (v: string) => v },
    destinations: { passphraseFor: async () => 'p' },
    clusterRepo: { findOne: async () => ({ kubeconfigEncrypted: 'kc' }) },
    appRepo: {
      findOne: jest.fn(async () => structuredClone(app)),
      update: jest.fn(async (_: unknown, set: object) => {
        events.push('row');
        Object.assign(app, set);
      }),
    },
    writeShipperConfig: async () => undefined,
    requireServer: async function () {
      return this.resolveTarget('app-1');
    },
    k8s: {
      listResourcesByLabel: async () => [
        { spec: { containers: [{ name: 'flui-binlog-shipper' }] } },
      ],
      deleteResource: async () => undefined,
      patchSecret: jest.fn(async () => events.push('secret')),
      execInPod: jest.fn(async (...args: any[]) => {
        const script = Buffer.from(
          /echo (\S+) \|/.exec(args[4][2])![1],
          'base64',
        ).toString();
        if (script.includes('SET GLOBAL')) {
          events.push('server');
          ran.push(script);
        }
        if (script.includes('--stop-position=5')) {
          return unreadable ? 'FLUI_LOGS_UNREADABLE' : '';
        }
        if (script.includes('FLUI_FEATURES_READ')) return 'FLUI_FEATURES_READ';
        return '';
      }),
    },
  });
  return { s, app, ran, events };
}

const destination: any = { id: 'd' };

describe('a database with a backup policy, when it starts again', () => {
  it('keeps every change not copied yet: its configuration has no limit', async () => {
    const { s, app, events } = world();

    await s.enable('app-1', destination);

    expect(read(app.configFiles[1].content).max_binlog_total_size).toBe('0');
    expect(app.configFiles[0].content).toBe('x');
    expect(s.k8s.patchSecret).toHaveBeenCalledWith(
      'kc',
      'ns',
      'nextcloud-db-secret',
      { 'file-1': app.configFiles[1].content },
    );
    expect(events).toEqual(['row', 'secret', 'server']);
  });

  it('writes the running configuration again even when the record is right', async () => {
    const { s } = world();
    await s.enable('app-1', destination);
    await s.enable('app-1', destination);
    expect(s.appRepo.update).toHaveBeenCalledTimes(1);
    expect(s.k8s.patchSecret).toHaveBeenCalledTimes(2);
  });

  it('has its own limit back when the policy goes, even if the database is down', async () => {
    const { s, app, ran } = world();
    await s.enable('app-1', destination);

    const { execInPod } = s.k8s;
    s.k8s.execInPod = jest.fn(async () => {
      throw new Error('No running pod');
    });
    await expect(s.disable('app-1')).rejects.toThrow('No running pod');
    expect(app.configFiles[1].content).toBe(CONTENT);
    expect(s.k8s.patchSecret).toHaveBeenLastCalledWith(
      'kc',
      'ns',
      'nextcloud-db-secret',
      { 'file-1': CONTENT },
    );

    s.k8s.execInPod = execInPod;
    await s.disable('app-1');
    // The file the server was started with says 0 by now.
    expect(ran.at(-1)).toContain('LIMIT=1G');
  });

  it('has its own limit back when nothing can ever copy its changes', async () => {
    const { s, app, ran } = world({ unreadable: true });
    app.configFiles[1].content = holdLogs(CONTENT);
    await s.enable('app-1', destination);
    expect(app.configFiles[1].content).toBe(CONTENT);
    expect(ran.at(-1)).toContain('LIMIT=1G');
  });
});

describe('changes kept on the volume because they could not be copied', () => {
  const GB = 1024 * 1024;

  it('are said, with the numbers, when they are filling it', () => {
    const said = logsFillingProblem(`FLUI_LOGS ${3 * GB} ${10 * GB} ${1 * GB}`);
    expect(said).toMatch(/3\.0 GB/);
    expect(said).toMatch(/90%/);
    expect(said).toMatch(/kept/);
    expect(said).not.toMatch(/binlog|PVC|volume claim/i);
  });

  it.each([
    ['there is room', `FLUI_LOGS ${3 * GB} ${10 * GB} ${5 * GB}`],
    ['something else fills it', `FLUI_LOGS ${GB / 10} ${10 * GB} ${GB}`],
    ['nobody could say', ''],
  ])('are not worth a word when %s', (_, said) => {
    expect(logsFillingProblem(said)).toBeNull();
  });

  it('are something to look at, not changes that do not arrive', async () => {
    const { s } = world();
    s.k8s.execInPod = jest.fn(async (...args: any[]) =>
      Buffer.from(/echo (\S+) \|/.exec(args[4][2])![1], 'base64')
        .toString()
        .includes('FLUI_LOGS"')
        ? `FLUI_LOGS ${3 * GB} ${10 * GB} ${GB}`
        : '',
    );
    expect(await s.storageNotice('app-1')).toMatch(/90% full/);
    expect(await s.logShippingProblem('app-1')).toBeNull();
  });

  it('are not said to have room when the database did not answer', async () => {
    const { s } = world();
    s.k8s.execInPod = jest.fn(async () => '');
    await expect(s.storageNotice('app-1')).rejects.toThrow();
  });

  it('are measured with what the database image has', () => {
    const { stdout, status } = spawnSync(
      'sh',
      [
        '-c',
        `mariadb() { case "$*" in *log_bin_basename*) echo /nowhere/binlog;; esac; }\ndu() { printf '100\\ta\\n200\\tb\\n'; }\ndf() { printf 'h\\n/dev/x 1000 700 300 70%% /v\\n'; }\n${LOGS_FILLING_SCRIPT('mariadb')}`,
      ],
      { encoding: 'utf8' },
    );
    expect(status).toBe(0);
    expect(stdout.trim()).toBe('FLUI_LOGS 300 1000 300');
  });
});

describe('storage that does not answer', () => {
  it('is given up on soon, so that the warning comes while there is still room', () => {
    expect(listRepositoryScript().match(/--contimeout 10s/g)).toHaveLength(2);
  });
});
