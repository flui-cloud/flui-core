import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import {
  prepareServerScript,
  releaseServerScript,
} from './mariadb-pitr-scripts.util';

/** The server's own tool prints the options of its configuration files. */
function run(script: string, configured: string): string[] {
  const { stdout, status } = spawnSync(
    'sh',
    [
      '-c',
      `my_print_defaults() { printf '%s\\n' "$CONFIGURED"; }\nclient() { echo "$2"; }\n${script}`,
    ],
    { env: { ...process.env, CONFIGURED: configured }, encoding: 'utf8' },
  );
  expect(status).toBe(0);
  return stdout.split('\n').filter((l) => l.includes('max_binlog_total_size'));
}

const setTo = (bytes: number) => [
  `SET GLOBAL max_binlog_total_size = ${bytes}`,
];

describe('the room the binary logs of a MariaDB may take', () => {
  it('has no limit while a backup policy copies them', () => {
    expect(
      run(
        prepareServerScript('client', { keepLogs: true }),
        '--max_binlog_total_size=1G',
      ),
    ).toEqual(setTo(0));
  });

  it.each([
    ['--log_bin\n--max_binlog_total_size=1G', 1_073_741_824],
    ['--max-binlog-total-size=512M', 536_870_912],
    ['--max_binlog_total_size=4096', 4096],
    ['--log_bin', 0],
  ])('goes back to what its configuration says: %j', (configured, bytes) => {
    expect(run(releaseServerScript('client'), configured)).toEqual(
      setTo(bytes),
    );
    expect(
      run(prepareServerScript('client', { keepLogs: false }), configured),
    ).toEqual(setTo(bytes));
  });
});

describe('the database of Nextcloud', () => {
  const seed = load(
    readFileSync(
      join(__dirname, '../../catalog/seed/nextcloud.flui.yaml'),
      'utf8',
    ),
  ) as any;
  const part = (name: string) =>
    seed.spec.components.find((c: any) => c.name === name);

  it('keeps binary logs within a part of its volume', () => {
    const { content } = part('db').configFiles[0];
    expect(content).toContain('log_bin = /var/lib/mysql/binlog');
    const limit = Number(/max_binlog_total_size = (\d+)G/.exec(content)?.[1]);
    const volume = Number(/(\d+)Gi/.exec(part('db').volumes[0].size)?.[1]);
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThanOrEqual(volume / 4);
  });

  it('names its credentials the way the application reads them', () => {
    const names = part('db').env.map((e: any) => e.name);
    const read = seed.spec.components
      .flatMap((c: any) => c.env ?? [])
      .flatMap((e: any) => [
        ...String(e.value ?? '').matchAll(/components\.db\.env\.(\w+)/g),
      ])
      .map((m: RegExpMatchArray) => m[1]);
    expect(read.length).toBeGreaterThan(0);
    expect(names).toEqual(expect.arrayContaining(read));
  });
});
