/** How a swap of the volumes of a database ended, for one that did not go as asked. */
export interface SwapEnd {
  /** What went wrong first. Null when only the start of the database did. */
  why: string | null;
  /**
   * Which data the claim of the database has. `lost`: none of the two, so it
   * would start on an empty volume. `unseen`: the cluster never said.
   */
  holds: 'own' | 'restored' | 'lost' | 'unseen';
  /** It ran before the swap. */
  ran: boolean;
  /** It was told to start again; for `lost`, to stay stopped. */
  told: boolean;
  /** The restored data is attached to it. Undefined: not known. */
  isBound?: boolean;
  ownVolume: string;
  restoredVolume: string;
  /** The volume of the application that has the data from before. Null: none has. Undefined: not known. */
  previous?: string | null;
  /** Whether the restored volume is still one of the application. Undefined: not known. */
  isRestoredListed?: boolean;
}

const NOT_STARTED =
  'is stopped: Flui could not start it again. Start it once the cluster answers';

const own = ({ ran, told, restoredVolume, isRestoredListed }: SwapEnd) => [
  ran && !told ? `Its data is as it was, but the database ${NOT_STARTED}` : '',
  whereRestored(restoredVolume, isRestoredListed),
];

const restored = (end: SwapEnd) => [
  ofRestored(end),
  `The data it had before is kept in the volume ${end.ownVolume}${listed(end.previous)}`,
];

const lost = ({ told, ownVolume }: SwapEnd) => [
  told
    ? 'The database is left stopped, because its own volume could not be given back to it'
    : 'The own volume of the database could not be given back to it, and Flui could not make sure that it is stopped: it may run on an empty one',
  `Its data is kept in the volume ${ownVolume}`,
  'Do not start it before it has that volume again: it could start empty',
];

const unseen = ({ ownVolume }: SwapEnd) => [
  'The cluster did not answer, so Flui does not know whether the database still has its own volume, and did not start it again',
  `Its data is kept in the volume ${ownVolume}`,
  'Look at the volumes of the application once the cluster answers, then start it',
];

function ofRestored({ ran, told, isBound }: SwapEnd): string {
  if (ran && !told) {
    const isNotReady = isBound === false ? '. Its volume is not ready yet' : '';
    return `The database has the restored data, but ${NOT_STARTED}${isNotReady}`;
  }
  if (isBound === false) {
    return 'The database was given the restored data, but its volume is not ready, so Flui does not know whether it can start';
  }
  if (!ran) {
    return 'The database has the restored data all the same, and is stopped as it was';
  }
  return isBound
    ? 'The restored data is in use all the same: the database is started again on it'
    : 'The database is started again on the restored data, but Flui could not read whether its volume is ready';
}

const listed = (previous?: string | null): string => {
  if (previous) return `, as ${previous}`;
  return previous === null
    ? ', which is not among the volumes of the application'
    : '';
};

function whereRestored(volume: string, isListed?: boolean): string {
  if (isListed === undefined) return '';
  return isListed
    ? 'The volume it was to use is not removed: it is among the volumes of the application'
    : `The restored data is kept in the volume ${volume}, which is not among the volumes of the application`;
}

/** What went wrong, without what the client of the cluster adds: its address, and the whole answer. */
export function whyItFailed(error: Error): string {
  const { code, body } = error as { code?: unknown; body?: unknown };
  if (typeof code === 'number') {
    return `The cluster refused it: ${messageIn(body) ?? code}`;
  }
  const isSilent =
    typeof code === 'string' ||
    ['FetchError', 'AbortError'].includes(error.name);
  return isSilent ? 'The cluster did not answer' : error.message;
}

function messageIn(body: unknown): string | undefined {
  try {
    return (typeof body === 'string' ? JSON.parse(body) : body)?.message;
  } catch {
    return undefined;
  }
}

/** Sentences without a full stop at the end, as the first of them comes from an error. */
export function howItEnded(end: SwapEnd): string {
  const said = { own, restored, lost, unseen }[end.holds](end);
  return `${[end.why, ...said].filter(Boolean).join('. ')}.`;
}

/** For one that was refused once the database was stopped. */
export const stoppedForIt = ({ ran, told }: SwapEnd): string => {
  if (!ran) return '';
  return told
    ? ' The database was stopped for it and is started again, with its data as it was.'
    : ` The database was stopped for it. Its data is as it was, but it ${NOT_STARTED}.`;
};
