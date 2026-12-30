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

/** The whole line: what a row holds is quoted in others. */
const NO_ROLE =
  /^pg_restore: error: could not execute query: ERROR: {2}role "(.+)" does not exist$/m;

/** Somebody the dump names, who is not in the server it was loaded into. */
export const missingRole = (logs: string): string | null =>
  NO_ROLE.exec(logs)?.[1] ?? null;

const DAMAGED =
  'This backup is damaged or incomplete, so it cannot be restored. Choose another one';
const UNREAD =
  'The backup storage stopped answering before all of the backup was read, so it was not restored. The backup was not changed: check its storage, then restore it again';

/** What the storage, or its encryption, answered to whoever read the backup: a cause of its own, or null. */
export function whyUnread(fetched: string): 'damaged' | 'gone' | null {
  if (/failed to authenticate|bad password/i.test(fetched)) return 'damaged';
  return /(object|directory) not found|NoSuchKey|NoSuchBucket/i.test(fetched)
    ? 'gone'
    : null;
}

interface PodSeen {
  status?: {
    containerStatuses?: Array<{
      name: string;
      state?: {
        terminated?: { exitCode?: number; reason?: string };
      };
    }>;
  };
}

/** From here on it was killed, or never ran: a script of Flui ends with less, and says so to the other. */
const NOT_ITS_OWN_END = 126;
const NEVER_RAN = /StartError|ContainerCannotRun/;

/**
 * Why a load that still goes on will never end: one of the two that share it
 * was killed, and could not tell the other, which waits for it.
 */
export function whyHalfStopped(pod: PodSeen | undefined): string | null {
  const all = pod?.status?.containerStatuses ?? [];
  if (all.every((c) => c.state?.terminated)) return null;
  const killed = all.find(
    ({ state }) => state?.terminated?.exitCode >= NOT_ITS_OWN_END,
  );
  if (!killed) return null;
  if (NEVER_RAN.test(killed.state.terminated.reason)) {
    return 'The image of one of the two that load the backup could not run it, so it was not restored. The backup was not changed';
  }
  const isOutOfMemory = killed.state.terminated.reason === 'OOMKilled';
  if (killed.name === 'fetch') {
    return isOutOfMemory
      ? 'Reading the backup took all the memory it may have, so it was not restored. The backup was not changed'
      : 'What reads the backup was stopped before its end, so it was not restored. The backup was not changed: restore it again';
  }
  return isOutOfMemory
    ? 'Loading the backup took all the memory it may have, so it was stopped before its end. The backup was not changed'
    : 'What loads the backup was stopped before its end. The backup was not changed: restore it again';
}

/** Why a backup could not be loaded, in words a person can act on, or null. `fetched`: what whoever read it said. */
export function whyNotLoaded(logs: string, fetched = ''): string | null {
  if (/^FLUI_LOAD_UNREAD$/m.test(logs)) {
    switch (whyUnread(fetched)) {
      case 'damaged':
        return DAMAGED;
      case 'gone':
        return 'This backup is no longer in its storage, so it cannot be restored. Choose another one';
    }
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
    return DAMAGED;
  }
  const missing = /extension "([^"]+)" is not available/.exec(logs)?.[1];
  if (missing) {
    return `The database uses the extension ${missing}, which the image of the new one does not have`;
  }
  const role = missingRole(logs);
  if (role) {
    return `The backup needs the role "${role}", which the new database does not have`;
  }
  return null;
}
