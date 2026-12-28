import {
  BadRequestException,
  InternalServerErrorException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  backupFailureFrom,
  NOT_FINISHED,
  ProgramFailedError,
  volumeBackupFailureFrom,
} from './backup-failure.util';

const NOTICE =
  '2026/01/02 12:31:32 NOTICE: Config file "/root/.config/rclone/rclone.conf" not found - using defaults';
const PLACE =
  'flui_crypt:backups/flui/mariadb/app-1/g20260102122728/base/base-2026-01-02T1231/';

const exec = (...printed: string[]) =>
  'exec failed: command terminated with non-zero exit code: command terminated with exit code 1' +
  (printed.length ? ` — ${printed.join('\n')}` : '');

const STORAGE_SILENT =
  'The backup storage did not answer, so this backup was not finished.';
const KEYS_REFUSED =
  'The backup storage refused the keys that Flui has for it, so this backup was not finished.';
const NO_ROOM = 'A disk has no room left, so this backup was not finished.';
const DATABASE_SILENT =
  'The database did not answer, so this backup was not finished.';

describe('why a database backup failed, for people', () => {
  it.each([
    [
      'the storage of a MariaDB was off, as captured',
      exec(
        NOTICE,
        `2026/01/02 12:41:08 CRITICAL: Failed to create file system for "${PLACE}": is a file not a directory`,
      ),
      STORAGE_SILENT,
    ],
    [
      'MariaDB went away while it was copied, as captured',
      exec(
        NOTICE,
        `2026/01/02 12:31:33 NOTICE: Encrypted drive '${PLACE}': --checksum is in use but the source and destination have no hashes in common; falling back to --size-only`,
      ),
      NOT_FINISHED,
    ],
    [
      'storage that answers 503',
      exec(
        NOTICE,
        'Failed to rcat: operation error S3: PutObject, https response error StatusCode: 503, SlowDown',
      ),
      STORAGE_SILENT,
    ],
    [
      'storage that does not know the key',
      exec(
        NOTICE,
        'Failed to rcat: operation error S3: PutObject, https response error StatusCode: 403, api error InvalidAccessKeyId: key AKIAEXAMPLE',
      ),
      KEYS_REFUSED,
    ],
    [
      'a full disk',
      exec('mbstream: write error: No space left on device'),
      NO_ROOM,
    ],
    [
      'pgBackRest without its storage',
      exec(
        "ERROR: [049]: unable to connect to 's3.example.com:443': [110] Connection timed out",
      ),
      STORAGE_SILENT,
    ],
    [
      'pgBackRest with keys that are refused',
      exec(
        'ERROR: [039]: HTTP request failed with 403 (Forbidden): *** Path/Query ***',
      ),
      KEYS_REFUSED,
    ],
    [
      'pgBackRest without its database',
      exec(
        "WARN: unable to check pg1: [DbConnectError] unable to connect to 'dbname='postgres' port=5432': connection to server on socket failed: Connection refused",
        'ERROR: [056]: unable to find primary cluster - cannot proceed',
      ),
      DATABASE_SILENT,
    ],
    [
      'a dump without its database',
      'The database dump failed: pg_dump: error: connection to server at "shop-db", port 5432 failed: Connection refused',
      DATABASE_SILENT,
    ],
    [
      'a dump without its storage',
      'The database dump failed: Failed to rcat: dial tcp: lookup s3.example.com: no such host',
      STORAGE_SILENT,
    ],
    [
      'a dump that quotes a row',
      'The database dump failed: ERROR: invalid value "Ada Lovelace" password=hunter2',
      NOT_FINISHED,
    ],
    ['a program that printed nothing', exec(), NOT_FINISHED],
    [
      'a database that is not running',
      'No running pod found with selector "flui-app-id=app-1" in namespace "apps"',
      'The database is not running, so this backup was not finished.',
    ],
    [
      'a cluster that does not answer, which is not the storage',
      'HTTP-Code: 503 Message: dial tcp 192.0.2.1:10250: connection refused',
      NOT_FINISHED,
    ],
  ])('%s', (_what, raw, said) => {
    expect(backupFailureFrom(new Error(raw))).toBe(said);
  });

  describe('from what kopia 0.23.1 prints, as captured', () => {
    const STORE = 'http://s3.example.com/copies/backups/kopia/app-1';
    const connecting = (why: string) =>
      `can't connect to storage: error retrieving storage config from bucket "copies": ${why}`;
    const writing = (why: string) =>
      'Interval for full maintenance set to 168h0m0s.\n' +
      `unable to write diagnostics blob: unable to complete PutBlob(_log_20260102133434_c1d1_1) despite 10 retries: ${why}\n` +
      `error flushing writer: error flushing manifests: unable to write content: unable to create pending pack: unable to get session ID: unable to write session marker: unable to complete PutBlob(s85c5-s7814) despite 10 retries: StatObject: ${why}`;

    it.each([
      [
        'storage that is off',
        connecting(
          `Get "${STORE}/.storageconfig": dial tcp 192.0.2.1:443: connect: connection refused`,
        ),
        STORAGE_SILENT,
      ],
      [
        'storage whose name is unknown',
        connecting(
          `Get "${STORE}/.storageconfig": dial tcp: lookup s3.example.com on 192.0.2.1:53: no such host`,
        ),
        STORAGE_SILENT,
      ],
      [
        'storage whose machine is off',
        connecting(
          `Get "${STORE}/.storageconfig": dial tcp 192.0.2.1:443: connect: no route to host`,
        ),
        STORAGE_SILENT,
      ],
      ['a bare 503', connecting('503 Service Unavailable'), STORAGE_SILENT],
      [
        'storage that is too busy',
        connecting('Please reduce your request rate.'),
        STORAGE_SILENT,
      ],
      [
        'storage that goes away while it is written',
        writing(
          `Put "${STORE}/s85c5": Connection closed by foreign host ${STORE}/s85c5. Retry again.`,
        ),
        STORAGE_SILENT,
      ],
      [
        'a key it does not know',
        connecting(
          'The AWS Access Key Id you provided does not exist in our records.',
        ),
        KEYS_REFUSED,
      ],
      [
        'a secret that is wrong',
        connecting(
          'The request signature we calculated does not match the signature you provided.',
        ),
        KEYS_REFUSED,
      ],
      [
        'a secret that is wrong, on Garage',
        connecting('Forbidden: Invalid signature'),
        KEYS_REFUSED,
      ],
      ['a key that may not write', writing('Access Denied.'), KEYS_REFUSED],
      [
        'a full disk',
        'error connecting to repository: unable to write config file: error writing file: cannot write data to tempfile "/flui/work/repository.config17": write /flui/work/repository.config17: no space left on device\n' +
          '2026-01-02 13:39:35.6 +0000 UTC write error: write /flui/work/logs/cli-logs/kopia-connect.1.log: no space left on device',
        NO_ROOM,
      ],
      [
        'the passphrase of another repository',
        'error connecting to repository: unable to create format manager: invalid repository password',
        NOT_FINISHED,
      ],
      [
        'a file it could not read, whatever its name says',
        'Snapshotting flui@app-1:/flui/volumes/data ...\n' +
          'Error when processing "Access Denied 502 no space left on device.txt": unable to open file: unable to open local file: open /flui/volumes/data/x.txt: no such file or directory\n' +
          'Found 1 fatal error(s) while snapshotting flui@app-1:/flui/volumes/data.',
        NOT_FINISHED,
      ],
      ['nothing', '', NOT_FINISHED],
    ])('%s', (_what, printed, said) => {
      const error = new ProgramFailedError(
        'kopia Job shop/kopia-snap-1 failed: cut short',
        printed,
      );
      expect(backupFailureFrom(error)).toBe(said);
      expect(volumeBackupFailureFrom('data', error)).toBe(`data: ${said}`);
    });
  });

  it('says that another one was still at work', () => {
    expect(
      backupFailureFrom(
        new Error(
          'Another kopia Job on this repository has been running for 30 minutes; not starting a second one',
        ),
      ),
    ).toBe(
      'Another backup or restore of this application was still running, so this backup was not finished.',
    );
  });

  it('puts no name before a refusal of Flui, which has its own words', () => {
    expect(
      volumeBackupFailureFrom('data', new BadRequestException('Stop it.')),
    ).toBe('Stop it.');
  });

  it.each([
    new BadRequestException('This database cannot be dumped.'),
    new ServiceUnavailableException('Its storage could not be read.'),
  ])('leaves a refusal of Flui as it is', (refusal) => {
    expect(backupFailureFrom(refusal)).toBe(refusal.message);
  });

  it.each([
    new InternalServerErrorException('relation "x" does not exist'),
    'boom',
    undefined,
  ])('says no more than that of anything else', (error) => {
    expect(backupFailureFrom(error)).toBe(NOT_FINISHED);
  });
});
