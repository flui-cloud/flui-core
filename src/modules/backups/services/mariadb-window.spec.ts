import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseRepositoryListing,
  parseServerLogs,
  repositoryWindow,
  serverLogsScript,
} from './mariadb-pitr-scripts.util';

const T = (minute: number) =>
  `2026-12-27 10:${String(minute).padStart(2, '0')}:00`;
const iso = (minute: number) => `${T(minute).replace(' ', 'T')}Z`;
const epoch = (minute: number) => Date.parse(iso(minute)) / 1000;

/** Logs in the storage as `[number, uploaded at, size or null when compressed]`; on the server as `[number, size, created at]`. */
const newest = (
  stored: Array<[number, number, number | null]>,
  server: Array<[number, number, number]> | null,
) =>
  repositoryWindow(
    parseRepositoryListing(
      `BASES=${T(0)};base-a/binlog_info \nLOGS=${stored
        .map(
          ([n, at, size]) =>
            `${T(at)};binlog.00000${n}${size === null ? '.zst;77' : `;${size}`}`,
        )
        .join(' ')} `,
    ),
    server &&
      parseServerLogs(
        server
          .map(([n, size, at]) => `binlog.00000${n} ${size} ${epoch(at)}`)
          .join('\n'),
      ),
  ).newestRecoverable;

describe('up to when a MariaDB can be brought back', () => {
  it('is when its newest log was saved, with every one before it', () => {
    expect(
      newest(
        [
          [1, 5, null],
          [2, 20, 400],
        ],
        [
          [1, 900, 0],
          [2, 450, 4],
        ],
      ),
    ).toBe(iso(20));
  });

  it('is not when the copies started again, while some are still to come', () => {
    // The storage did not answer from 10:12 to 10:40, and only 3 is there since.
    const server: Array<[number, number, number]> = [
      [1, 900, 0],
      [2, 900, 8],
      [3, 900, 14],
      [4, 900, 25],
      [5, 200, 39],
    ];
    expect(
      newest(
        [
          [1, 9, null],
          [2, 41, null],
          [3, 41, null],
        ],
        server,
      ),
    ).toBe(iso(25));
    // What was being written when the storage went away is there in part.
    expect(
      newest(
        [
          [1, 9, null],
          [2, 12, 500],
          [3, 41, null],
        ],
        server,
      ),
    ).toBe(iso(12));
    expect(
      newest(
        [
          [1, 9, null],
          [2, 41, null],
          [3, 41, null],
          [4, 41, null],
        ],
        server,
      ),
    ).toBe(iso(39));
  });

  it('does not wait for logs older than the first copy', () => {
    expect(
      newest(
        [[3, 20, 400]],
        [
          [1, 900, 0],
          [2, 900, 1],
          [3, 400, 2],
        ],
      ),
    ).toBe(iso(20));
  });

  it('is what the storage says when the server does not answer', () => {
    expect(
      newest(
        [
          [1, 9, null],
          [3, 41, null],
        ],
        null,
      ),
    ).toBe(iso(41));
    expect(newest([], [[1, 900, 0]])).toBeNull();
  });

  it('reads the logs of the server itself, and none of what is beside them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'logs-'));
    const log = Buffer.alloc(40);
    log.writeUInt32LE(epoch(7), 4);
    writeFileSync(join(dir, 'binlog.000002'), log);
    writeFileSync(join(dir, 'binlog.000002.idx'), 'x');
    writeFileSync(join(dir, 'binlog.index'), 'x');
    const { stdout, status } = spawnSync(
      'sh',
      [
        '-c',
        `mariadb() { echo ${dir}/binlog; }\nstat() { wc -c < "$3" | tr -d ' '; }\n${serverLogsScript('mariadb')}`,
      ],
      { encoding: 'utf8' },
    );
    expect(status).toBe(0);
    expect(parseServerLogs(stdout)).toEqual([
      { name: 'binlog.000002', size: 40, createdAt: epoch(7) },
    ]);
    expect(parseServerLogs('')).toBeNull();
  });
});

it('is read whole however many changes were saved: one every five minutes for years', () => {
  const logs = Array.from({ length: 300_000 }, (_, i) => ({
    at: '2026-12-27 10:00:00',
    path: `binlog.${String(i + 1).padStart(6, '0')}.zst`,
    size: 10,
  }));
  const { newestRecoverable } = repositoryWindow(
    {
      bases: [{ at: '2026-12-20 10:00:00', path: 'base-1/binlog_info' }],
      logs,
    },
    [{ name: 'binlog.300000', size: 10, createdAt: 1_798_365_600 }],
  );
  expect(newestRecoverable).toBe('2026-12-27T10:00:00Z');
});
