jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MariadbPitrService } from './mariadb-pitr.service';
import { refusalFrom } from './mariadb-restore-refusal.util';

const script = readFileSync(
  join(__dirname, '../../../../images/mariadb-shipper/restore.sh'),
  'utf8',
);
/** Every way the script gives up, as it writes it. */
const refusals = [...script.matchAll(/\bdie "((?:[^"\\]|\\.)*)"/g)]
  .map(([, text]) =>
    text
      .replace(/\$\(cat "\$BINLOG_INFO"\)|(?:\$\(cat $)/, 'S3CRET-row')
      .replace(/\$\(tail.*$/, 'S3CRET-row')
      .replace('$START_FILE', 'binlog.000004')
      .replace('$BASE_REMOTE', 'flui:S3CRET-bucket/base')
      .replace('$PREV', '4')
      .replace('$num', '6')
      .replace('$f', 'binlog.000005')
      .replaceAll('$TARGET_TIME', '2026-12-27 10:00:00')
      .replace('$BASE_LABEL', 'base-2026-12-27T1000')
      .replace('$chosen_at', '2026-12-27 11:00:00')
      .replace('$READ_WHOLE', 'The storage was read whole.'),
  )
  .map((text) => `[restore] REFUSED: ${text}`);

describe('why the companion of a MariaDB did not lay the data down', () => {
  it('is found in the script', () => {
    expect(refusals.length).toBeGreaterThan(18);
  });

  it.each(refusals.filter((text) => !/directory is not empty/.test(text)))(
    'is told in words of its own: %s',
    (line) => {
      const { said } = refusalFrom(`some rows\n${line}\n`) ?? { said: '' };
      expect(said).toMatch(/^[A-Z].*\.$/);
      expect(said).not.toMatch(
        /S3CRET|repository|REFUSED|datadir|binlog_info|rclone|zstd|\$/,
      );
    },
  );

  it('is not what a second start finds, nor a log without any', () => {
    const second = refusals.find((text) => /is not empty/.test(text));
    expect(refusalFrom(second)).toBeNull();
    expect(refusalFrom('[restore] base backup: base-1\n')).toBeNull();
  });

  it('is only its log when it says exactly that', () => {
    const lost = refusals.filter((text) => refusalFrom(text)?.missingLog);
    expect(lost).toHaveLength(1);
    expect(refusalFrom(lost[0]).missingLog).toBe('binlog.000004');
  });

  it('is told apart: a full disk, a storage that stopped answering', () => {
    const fetch = '[restore] REFUSED: could not fetch the base backup';
    expect(refusalFrom(`No space left on device\n${fetch}`).said).toMatch(
      /no room/,
    );
    expect(refusalFrom(`StatusCode: 503, SlowDown\n${fetch}`).said).toMatch(
      /did not answer/,
    );
  });
});

describe('a storage that did not answer', () => {
  it('is never told as a backup that is not there', () => {
    const { said, unread } = refusalFrom(
      '[restore] REFUSED: the backup storage could not be read',
    );
    expect(unread).toBe(true);
    expect(said).toMatch(/could not be read.*Nothing in it was changed/);
  });

  it.each([
    'no base backup exists in x. Binary logs alone cannot be restored',
    'no base backup had finished by 2026. The oldest one',
    'no binary logs are in the repository, so nothing can be replayed',
    'the binary logs jump from 4 to 6. Restoring across',
    'the base backup ends inside binlog.000004, which is not in the repository. Replaying',
  ])('may be why, when a companion that hides it says: %s', (line) => {
    const old = refusalFrom(`[restore] REFUSED: ${line}`);
    expect(old.unread).toBe(true);
    expect(old.said).toMatch(/or it did not answer.*Nothing in it was changed/);
    const sure = refusalFrom(
      `[restore] REFUSED: ${line} The storage was read whole.`,
    );
    expect(sure.unread).toBeUndefined();
    expect(sure.said).not.toMatch(/did not answer/);
  });
});

describe('where it is read', () => {
  const lost =
    '[restore] REFUSED: the binary logs jump from 4 to 6. Restoring across';
  const again =
    '[restore] REFUSED: the data directory is not empty. A restore writes';

  const service = (status: object, logs: Record<string, string>) => {
    const getPodLogs = jest.fn(
      async (
        _k: string,
        _p: string,
        _n: string,
        _c: string,
        _t: number,
        previous?: boolean,
      ) => logs[previous ? 'previous' : 'current'] ?? '',
    );
    const s: any = Object.create(MariadbPitrService.prototype);
    Object.assign(s, {
      resolveTarget: async () => ({
        kubeconfig: 'k',
        namespace: 'n',
        labelSelector: 'l',
      }),
      k8s: {
        listPodsByLabel: async () => [
          {
            metadata: { name: 'db-0' },
            status: {
              initContainerStatuses: [
                { name: 'flui-mariadb-restore', restartCount: 0, ...status },
              ],
            },
          },
        ],
        getPodLogs,
      },
    });
    return { s, getPodLogs };
  };

  it('is the first start, also when the second one already complains of what it left', async () => {
    const { s, getPodLogs } = service(
      { restartCount: 1, state: { waiting: { reason: 'CrashLoopBackOff' } } },
      { current: again, previous: lost },
    );
    expect((await s.restoreRefused('app-1')).said).toMatch(/4 and 6/);
    expect(getPodLogs.mock.calls[0][3]).toBe('flui-mariadb-restore');
  });

  it('is of no interest once a later start laid the data down', async () => {
    const { s } = service(
      {
        restartCount: 1,
        ready: true,
        state: { terminated: { exitCode: 0 } },
      },
      { previous: lost },
    );
    expect(await s.restoreRefused('app-1')).toBe('laid');
  });

  it('is not looked for while it is at work', async () => {
    const { s, getPodLogs } = service({ state: { running: {} } }, {});
    expect(await s.restoreRefused('app-1')).toBeNull();
    expect(getPodLogs).not.toHaveBeenCalled();
  });
});
