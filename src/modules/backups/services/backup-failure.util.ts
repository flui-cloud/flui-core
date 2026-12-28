import { HttpException, HttpStatus } from '@nestjs/common';
import { FULL_DISK, NO_ANSWER } from './mariadb-restore-refusal.util';
import { PG_KEYS_REFUSED, PG_NO_ANSWER } from './pgbackrest-config.util';

export const NOT_FINISHED =
  'This backup was not finished. The log of Flui has the details.';

const because = (reason: string) =>
  `${reason}, so this backup was not finished.`;

/** The message quotes only the start of what the program printed; this keeps its last lines whole. */
export class ProgramFailedError extends Error {
  constructor(
    message: string,
    readonly printed: string,
  ) {
    super(message);
  }
}

/** A line of kopia on one file: its name is the person's, and may say anything. */
const ON_A_FILE = /^Error when processing ".*$/gm;

/** What a program of the backup printed, after what the cluster says of its end. */
const PRINTED =
  /^(?:exec failed: [^—]*— |The database dump failed: )([\s\S]+)$/;

/** How rclone ends when the storage never answered whether the new copy is there. */
const NEVER_ANSWERED =
  /Failed to create file system for .*is a file not a directory/;

/** The storage's own words, which kopia prints without their code. */
const KEYS_NOT_TAKEN =
  /StatusCode: 40[13]\b|Access Denied|Forbidden: |Access Key Id you provided does not exist|request signature we calculated does not match/;
const WENT_AWAY =
  /Connection closed by foreign host|Please reduce your request rate/;

const SAID: Array<[RegExp[], string]> = [
  [
    [/connection to server|unable to connect to 'dbname|Can't connect to/],
    because('The database did not answer'),
  ],
  [[FULL_DISK], because('A disk has no room left')],
  [
    [PG_KEYS_REFUSED, KEYS_NOT_TAKEN],
    because('The backup storage refused the keys that Flui has for it'),
  ],
  [
    [NEVER_ANSWERED, WENT_AWAY, NO_ANSWER, PG_NO_ANSWER],
    because('The backup storage did not answer'),
  ],
];

/**
 * Why a backup failed, for people. A refusal of Flui is written for them; what
 * a program printed may hold rows or places, and is for the log.
 */
export function backupFailureFrom(error: unknown): string {
  if (error instanceof HttpException) {
    const status = error.getStatus();
    return status < 500 || status === HttpStatus.SERVICE_UNAVAILABLE
      ? error.message
      : NOT_FINISHED;
  }
  const raw = error instanceof Error ? error.message : '';
  if (raw.startsWith('No running pod found')) {
    return because('The database is not running');
  }
  if (raw.startsWith('Another kopia Job on this repository')) {
    return because(
      'Another backup or restore of this application was still running',
    );
  }
  const printed =
    error instanceof ProgramFailedError
      ? error.printed.replace(ON_A_FILE, '')
      : PRINTED.exec(raw)?.[1];
  if (!printed) return NOT_FINISHED;
  return (
    SAID.find(([signs]) => signs.some((sign) => sign.test(printed)))?.[1] ??
    NOT_FINISHED
  );
}

/** The same for one volume, by its name. A refusal of Flui already names what it is about. */
export function volumeBackupFailureFrom(
  volume: string | undefined,
  error: unknown,
): string {
  const said = backupFailureFrom(error);
  const isOwn = error instanceof HttpException && said === error.message;
  return isOwn || !volume ? said : `${volume}: ${said}`;
}
