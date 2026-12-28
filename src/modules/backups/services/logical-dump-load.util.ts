/** Lines that quote what is in the data, or the command that carried it. */
const QUOTES_DATA =
  /^\s*(CONTEXT|DETAIL|STATEMENT|HINT|Command was)\b|\bCONTEXT: |--------------|^(INSERT|COPY) /;

/** The end of what a job said, without a word of what was in the database. */
export const tellableLog = (logs: string): string =>
  logs
    .trim()
    .split('\n')
    .filter((line) => !QUOTES_DATA.test(line))
    .slice(-6)
    .map((line) => line.slice(0, 300))
    .join(' | ');

const UNREAD =
  'The backup storage stopped answering before all of the backup was read, so it was not restored. The backup was not changed: check its storage, then restore it again';

interface PodSeen {
  status?: {
    containerStatuses?: Array<{
      name: string;
      state?: {
        running?: unknown;
        terminated?: { exitCode?: number; reason?: string };
      };
    }>;
  };
}

/**
 * Why a load that still goes on will never end: whoever reads the storage for
 * it ended badly, and one that was killed could not even say so.
 */
export function whyReadingStopped(pod: PodSeen | undefined): string | null {
  const all = pod?.status?.containerStatuses ?? [];
  const ended = all.find((c) => c.name === 'fetch')?.state?.terminated;
  if (!ended?.exitCode) return null;
  if (!all.some((c) => c.name !== 'fetch' && c.state?.running)) return null;
  if (ended.reason === 'OOMKilled') {
    return 'Reading the backup took all the memory it may have, so it was not restored. The backup was not changed';
  }
  return ended.exitCode > 128
    ? 'What reads the backup was stopped before its end, so it was not restored. The backup was not changed: restore it again'
    : UNREAD;
}

/** Why a backup could not be loaded, in words a person can act on, or null. */
export function whyNotLoaded(logs: string): string | null {
  if (/^FLUI_LOAD_UNREAD$/m.test(logs)) {
    return UNREAD;
  }
  if (
    /No space left on device|could not (extend|write)|disk full|table .* is full|errno: 28/i.test(
      logs,
    )
  ) {
    return 'The new database has no room for this backup. Free space on the server, or restore it where there is more';
  }
  if (
    /FLUI_LOAD_INCOMPLETE|unexpected end of file|could not read from input file|not in gzip format|crc error|invalid compressed data|does not appear to be a valid archive|input file is too short|could not uncompress|failed to authenticate decrypted block|unexpected EOF|bad magic/i.test(
      logs,
    )
  ) {
    return 'This backup is damaged or incomplete, so it cannot be restored. Choose another one';
  }
  const missing = /extension "([^"]+)" is not available/.exec(logs)?.[1];
  if (missing) {
    return `The database uses the extension ${missing}, which the image of the new one does not have`;
  }
  return null;
}
