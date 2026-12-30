jest.mock('@kubernetes/client-node', () => ({}));

import { restoreFailureFrom } from './pgbackrest-config.util';
import { PgBackrestService } from './pgbackrest.service';

const ABORTED = 'P00   INFO: restore command end: aborted with exception [075]';
const error = (text: string) => `2026-10-01 03:59:29.423 P00  ERROR: ${text}\n`;

describe('why a PostgreSQL was not restored, in words for the person', () => {
  it('names an image that cannot open an encrypted repository', () => {
    const logs = [
      "2026-10-01 03:59:29.423 P00   WARN: repo1: [FormatError] unable to load info file '/flui/x/pgbackrest/app/encrypted/backup/main/backup.info' or '/flui/x/pgbackrest/app/encrypted/backup/main/backup.info.copy':",
      "2026-10-01 03:59:29.423 P00  ERROR: [075]: unable to find backup set with stop time less than '2026-10-01 03:47:20+00'",
    ].join('\n');
    expect(restoreFailureFrom(logs)).toMatch(/update the flui-postgres image/);
  });

  it.each([
    [
      "[075]: unable to find backup set with stop time less than '2026-09-01 00:00:00+00'",
      /no copy from before the moment you chose/,
    ],
    ['[075]: backup set 20260926-211800F is not valid', /no longer there/],
    [
      "[103]: unable to find a valid repository:\n  repo1: [FileMissingError] unable to load info file '/S3CRET/backup.info'",
      /could not be found/,
    ],
    [
      '[103]: unable to find a valid repository:\n  repo1: [ProtocolError] HTTP request failed with 503 (Service Unavailable)\n*** Path/Query ***:\nGET /S3CRET',
      /could not be read.*Nothing in it was changed/,
    ],
    [
      "[049]: unable to connect to 'S3CRET:443': [110] Connection timed out",
      /could not be read.*Nothing in it was changed/,
    ],
    [
      '[039]: HTTP request failed with 403 (Forbidden): S3CRET',
      /refused the keys/,
    ],
    [
      "[095]: unable to flush '/S3CRET': [28] No space left on device",
      /no room/,
    ],
    [
      "[029]: error restoring 'S3CRET': actual checksum 'x' does not match expected checksum 'y'",
      /damaged/,
    ],
    ['[099]: something else about S3CRET', /could not be laid down/],
  ])('tells %s without a word of it', (text, said) => {
    const told = restoreFailureFrom(error(text));
    expect(told).toMatch(said);
    expect(told).toMatch(/^[A-Z].*\.$/);
    expect(told).not.toMatch(/S3CRET|pgBackRest|repo1|\[/);
  });

  it('says nothing when the logs hold no error', () => {
    expect(restoreFailureFrom('database system is ready')).toBeNull();
  });
});

describe('what the starts of a PostgreSQL say of its restore', () => {
  const service = (
    logs: { current?: string; previous?: string },
    restartCount = 1,
  ) =>
    Object.assign(Object.create(PgBackrestService.prototype), {
      resolveTarget: async () => ({ container: 'pg' }),
      k8s: {
        listPodsByLabel: async () => [
          {
            metadata: { name: 'pg-0' },
            status: {
              containerStatuses: [
                { name: 'pg', restartCount, state: { running: {} } },
              ],
            },
          },
        ],
        getPodLogs: async (...args: unknown[]) =>
          (args[5] ? logs.previous : logs.current) ?? '',
      },
    }) as PgBackrestService;
  const refused = `${error('[075]: backup set x is not valid')}${ABORTED}`;

  it('is a refusal when the files were never laid down', async () => {
    const seen = await service({ previous: refused }).restoreRefused('a');
    expect(seen).toMatchObject({ said: expect.stringMatching(/no longer/) });
  });

  it('is no refusal when only a piece of the log could not be read', async () => {
    const seen = await service({
      previous: `P00   INFO: restore command end: completed successfully\n${error('[103]: x')}P00   INFO: archive-get command end: aborted with exception [103]`,
    }).restoreRefused('a');
    expect(seen).toBe('laid');
  });

  it('is over once a later start laid them down', async () => {
    const seen = await service({
      current: 'P00   INFO: restore command end: completed successfully',
      previous: refused,
    }).restoreRefused('a');
    expect(seen).toBe('laid');
  });

  it('finds that the log ended before the moment also in the start before this one', async () => {
    const s = service({
      current: 'starting',
      previous: 'recovery ended before configured recovery target was reached',
    });
    expect(await s.endedBeforeTarget('a')).toBe(true);
  });
});
