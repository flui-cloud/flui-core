/**
 * A removal is a series of passes: ask, look, and look again until a reading
 * of the cluster finds nothing. The first ones follow each other quickly,
 * because most things go within seconds; after about ten minutes the periodic
 * check takes over.
 */
export function removalPassDelayMs(pass: number): number | null {
  if (pass < 5) return 3_000;
  if (pass < 15) return 10_000;
  if (pass < 30) return 30_000;
  return null;
}

/** A server that does not answer is asked a few times, then left to the periodic check. */
export const UNREACHABLE_PASSES = 5;

/** The periodic check looks once or twice each time, not through every quick pass again. */
export const RESUMED_FROM_PASS = 28;

/** A removal touched more recently than this still has a pass behind it. */
export const REMOVAL_CARRIED_MS = 2 * 60 * 1000;

export function removalCarried(
  op: { createdAt: Date; updatedAt?: Date | null },
  now = new Date(),
): boolean {
  const last = (op.updatedAt ?? op.createdAt).getTime();
  return now.getTime() - last < REMOVAL_CARRIED_MS;
}

/**
 * Written on every removal started from this version on. One without it was
 * asked of an earlier version, maybe months ago: it is listed, and goes on
 * only when a person asks for it again.
 */
export const RESUMES = { resumes: true } as const;

export function resumesByItself(
  op: { metadata?: unknown } | null | undefined,
): boolean {
  return (op?.metadata as { resumes?: boolean } | null)?.resumes === true;
}

export const STOPPED_REMOVAL_MESSAGE =
  'This removal was started by an earlier version of Flui and stopped before it was finished. Ask for the deletion again to finish it.';

export const REMOVAL_UNREACHABLE =
  'The removal could not be confirmed, usually because the server did not answer. Flui keeps trying.';

const CLAIM = 'PersistentVolumeClaim/';

/** The volumes among what is still there, by name. */
export const claimsIn = (objects: string[]): string[] =>
  objects.filter((o) => o.startsWith(CLAIM)).map((o) => o.slice(CLAIM.length));

/** What is still there, in the words a person reads. */
export function describeRemains(objects: string[]): string {
  const volumes = claimsIn(objects).length;
  const others = objects.length - volumes;
  const volumeWord = volumes === 1 ? 'volume' : 'volumes';
  const partWord = others === 1 ? 'part' : 'parts';
  const parts = [
    volumes ? `${volumes} ${volumeWord}` : null,
    others ? `${others} other ${partWord}` : null,
  ].filter(Boolean);
  return `Still on the server: ${parts.join(' and ')}. Flui keeps trying until nothing is left.`;
}
