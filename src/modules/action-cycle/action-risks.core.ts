import { targetIn, whereIt } from './copy-target.core';
import type { SentenceClause } from './action-cycle.core';

/** One short line a person reads before answering. `risk`: something is lost, opened, copied or run that would not be otherwise. */
export interface ActionRisk {
  code: string;
  message: string;
  level: 'risk' | 'note';
}

/** Where what an action makes goes, by name. */
export interface ActionDestination {
  project: string;
  cluster: string;
  /** Null when the original is gone and nobody can tell. */
  sameAsOriginal: boolean | null;
}

/**
 * The risks of a request, with the contract of {@link SentenceClause}. Read
 * from the fields the route reads, at the top of its body: the query and
 * anything deeper are only what whoever asks wrote there. `taken` is what else
 * a yes covers, as Flui found it.
 */
export type RisksOf = (body: unknown, taken: readonly string[]) => ActionRisk[];

/** What Flui says of a request beside its sentence, stored with it. */
export interface ToldOfRequest {
  /** What the sentence ends with, after its dash. */
  clause?: string;
  /** Left out when the action declares none: then nothing is known of them. */
  risks?: ActionRisk[];
  destination?: ActionDestination;
}

export const risk = (code: string, message: string): ActionRisk => ({
  code,
  message,
  level: 'risk',
});

export const note = (code: string, message: string): ActionRisk => ({
  code,
  message,
  level: 'note',
});

const ELSEWHERE = 'goes_elsewhere';
const DELETES: ReadonlySet<string> = new Set([
  'data_deleted',
  'instances_deleted',
]);

/** What is lost for good, then where it goes, then the rest, and the notes at the end. */
const RANKS: ReadonlyArray<(r: ActionRisk) => boolean> = [
  ({ level, code }) => level === 'risk' && DELETES.has(code),
  ({ code }) => code === ELSEWHERE,
  ({ level }) => level === 'risk',
  () => true,
];
const rankOf = (r: ActionRisk): number => RANKS.findIndex((is) => is(r));

/** A clause that throws had nothing to say. */
export function saidBy(
  clause: SentenceClause | undefined,
  body: unknown,
): string | undefined {
  try {
    return clause?.(body)?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function destinationIn(body: unknown): ActionDestination | undefined {
  const target = targetIn(body);
  if (!target) return undefined;
  const { project, cluster, isAway, isOtherProject } = target;
  return {
    project,
    cluster,
    sameAsOriginal: isAway === null ? null : !isAway && !isOtherProject,
  };
}

/** Like a clause, one that throws says nothing: the words of the action are then shown whole. */
function risksIn(
  risksOf: RisksOf | undefined,
  body: unknown,
  taken: readonly string[],
): ActionRisk[] | undefined {
  try {
    return risksOf?.(body, taken);
  } catch {
    return undefined;
  }
}

export function toldOf(
  { clause, risks: risksOf }: { clause?: SentenceClause; risks?: RisksOf },
  body: unknown,
  taken: readonly string[] = [],
): ToldOfRequest {
  const destination = destinationIn(body);
  const declared = risksIn(risksOf, body, taken);
  const all = declared && [
    ...(destination?.sameAsOriginal === false
      ? [risk(ELSEWHERE, `${whereIt(body)}, not where the original is.`)]
      : []),
    ...declared,
  ];
  return {
    clause: saidBy(clause, body),
    risks: all?.sort((a, b) => rankOf(a) - rankOf(b)),
    destination,
  };
}

const isRisk = (value: unknown): value is ActionRisk => {
  const { code, message, level } = (value ?? {}) as Partial<ActionRisk>;
  return (
    typeof code === 'string' &&
    typeof message === 'string' &&
    (level === 'risk' || level === 'note')
  );
};

/** Off an answer of the API. A list with something else in it is no list: a risk left out in silence reads as none. */
export function readTold(value: unknown): ToldOfRequest {
  const { clause, risks, destination } = (value ?? {}) as Record<
    string,
    unknown
  >;
  const { project, cluster, sameAsOriginal } = (destination ??
    {}) as Partial<ActionDestination>;
  return {
    clause: typeof clause === 'string' ? clause : undefined,
    risks:
      Array.isArray(risks) && risks.every(isRisk)
        ? risks.map(({ code, message, level }) => ({ code, message, level }))
        : undefined,
    destination:
      typeof project === 'string' && typeof cluster === 'string'
        ? {
            project,
            cluster,
            sameAsOriginal:
              typeof sameAsOriginal === 'boolean' ? sameAsOriginal : null,
          }
        : undefined,
  };
}
