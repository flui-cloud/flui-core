import { AlertEventEntity } from '../observability/entities/alert-event.entity';
import { alertInWords } from '../observability/utils/alert-words';
import { CrashDiagnosisEntity } from '../scaling/entities/crash-diagnosis.entity';
import { NO_ENDPOINT_PATTERN_KEY } from '../scaling/services/recovery.core';
import {
  CAUSE_OF_ALERT,
  CAUSE_OF_CATEGORY,
  NO_PROBLEM,
  PLACE_OF_ALERT,
  ProblemCause,
  ProblemPlace,
  wordsOf,
} from './problem.words';

export type SubjectKind = 'application' | 'server' | 'cluster' | 'installation';
export type ProblemSeverity = 'critical' | 'warning' | 'info';

export interface Subject {
  kind: SubjectKind;
  id: string | null;
  name: string;
  clusterId: string | null;
}

export interface Problem {
  id: string;
  subject: Subject;
  cause: ProblemCause;
  /** The whole sentence, with the name of what it is about. */
  title: string;
  /** The same without the name, for a page that already says it. */
  short: string;
  means: string;
  detail: string | null;
  severity: ProblemSeverity;
  place: ProblemPlace;
  since: Date;
  endedAt: Date | null;
  /** True when nobody said it was over: it only stopped being reported. */
  endIsRough: boolean;
  times: number;
  /** The diagnosis that holds the evidence and what can be applied, when there is one. */
  diagnosisId: string | null;
}

export type DiagnosisRow = Pick<
  CrashDiagnosisEntity,
  | 'id'
  | 'applicationId'
  | 'category'
  | 'patternMatchedKey'
  | 'severity'
  | 'createdAt'
  | 'resolvedAt'
>;

const GRAVE: Record<string, number> = { critical: 0, warning: 1, info: 2 };

const severityOf = (value: string): ProblemSeverity =>
  value in GRAVE ? (value as ProblemSeverity) : 'warning';

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "is waiting for a server" as a line of its own: "Waiting for a server". */
const alone = (says: string) => capital(says.replace(/^is /, ''));

function told(
  cause: ProblemCause,
  name: string,
): Pick<Problem, 'cause' | 'title' | 'short' | 'means' | 'place'> {
  const { says, means, place } = wordsOf(cause);
  return {
    cause,
    title: `${name} ${says}`,
    short: alone(says),
    means,
    place,
  };
}

function ofDiagnosis(d: DiagnosisRow, subject: Subject): Problem {
  const cause =
    d.patternMatchedKey === NO_ENDPOINT_PATTERN_KEY
      ? 'unreachable'
      : CAUSE_OF_CATEGORY[d.category];
  return {
    id: `diagnosis-${d.id}`,
    subject,
    ...told(cause, subject.name),
    detail: null,
    severity: severityOf(d.severity),
    since: d.createdAt,
    endedAt: d.resolvedAt,
    endIsRough: false,
    times: 1,
    diagnosisId: d.id,
  };
}

/** How many there were is the news of failed sign-ins, and only the headline has it. */
function detailOf(
  cause: ProblemCause,
  { annotations }: AlertEventEntity,
  headline: string,
): string {
  const said = annotations?.description;
  if (!said) return headline;
  return cause === 'server_attempts' ? `${headline}. ${said}` : said;
}

function ofAlert(event: AlertEventEntity, subject: Subject): Problem {
  const cause = CAUSE_OF_ALERT[event.alertname] ?? 'other';
  const { headline, more } = alertInWords(event);
  const known = cause !== 'other';
  return {
    id: `alert-${event.id}`,
    subject,
    ...told(cause, subject.name),
    ...(!known && {
      title: headline,
      short: headline,
      place: PLACE_OF_ALERT[event.alertname] ?? 'monitoring',
    }),
    detail: known ? detailOf(cause, event, headline) : more,
    severity: severityOf(event.severity),
    since: event.startsAt,
    endedAt:
      event.status === 'firing' ? null : (event.endsAt ?? event.lastSeenAt),
    endIsRough: event.resolvedBy === 'timeout',
    times: 1,
    diagnosisId: null,
  };
}

const END = Number.MAX_SAFE_INTEGER;
const endOf = (p: Problem) => p.endedAt?.getTime() ?? END;
const meet = (a: Problem, b: Problem): boolean =>
  a.since.getTime() <= endOf(b) && b.since.getTime() <= endOf(a);

const subjectKey = ({ kind, id, name, clusterId }: Subject) =>
  `${kind}|${id ?? ''}|${clusterId ?? ''}|${id ? '' : name}`;

const sameProblem = (a: Problem, b: Problem): boolean =>
  a.cause === b.cause && (a.cause !== 'other' || a.title === b.title);

/** Two tellings of one problem: the diagnosis has the evidence, and the earliest start is the true one. */
function together(a: Problem, b: Problem): Problem {
  const bothOrNone = !!a.diagnosisId === !!b.diagnosisId;
  const aFirst = bothOrNone ? a.since > b.since : !!a.diagnosisId;
  const [first, second] = aFirst ? [a, b] : [b, a];
  const ended = Math.max(endOf(a), endOf(b));
  return {
    ...first,
    detail: first.detail ?? second.detail,
    severity: GRAVE[a.severity] <= GRAVE[b.severity] ? a.severity : b.severity,
    since: a.since < b.since ? a.since : b.since,
    endedAt: ended === END ? null : new Date(ended),
    endIsRough: endOf(a) >= endOf(b) ? a.endIsRough : b.endIsRough,
    times: a.times + b.times,
  };
}

function foldOne(told: Problem[], now: number): Problem[] {
  const out: Problem[] = [];
  for (const next of [...told].sort(
    (a, b) => a.since.getTime() - b.since.getTime(),
  )) {
    const at = out.findIndex((p) => sameProblem(p, next) && meet(p, next));
    if (at < 0) out.push(next);
    else out[at] = together(out[at], next);
  }
  return out.filter((p) => !out.some((q) => explains(q, p, now)));
}

/** What is only slow does not explain why nothing runs. */
const STOPS = new Set<ProblemCause>([
  'no_room',
  'out_of_memory',
  'configuration',
  'image',
  'keeps_stopping',
  'not_answering',
]);
/** Why an application stops, for one of which it is only known that it does. */
const WHY_IT_STOPS = new Set<ProblemCause>([
  'out_of_memory',
  'configuration',
  'image',
  'not_answering',
]);
/** An alert goes on for a while after what it was about has ended. */
const CATCH_UP_MS = 5 * 60_000;

const explains = (cause: Problem, effect: Problem, now: number): boolean => {
  const speaks =
    effect.cause === 'keeps_stopping'
      ? WHY_IT_STOPS.has(cause.cause)
      : !!wordsOf(effect.cause).symptom && STOPS.has(cause.cause);
  if (!speaks || !meet(cause, effect)) return false;
  return !!effect.endedAt || endOf(cause) + CATCH_UP_MS > now;
};

/** What is wrong now first, the gravest before the rest; then what is over, the latest first. */
export function inOrder(problems: Problem[]): Problem[] {
  return [...problems].sort((a, b) => {
    if (!a.endedAt !== !b.endedAt) return a.endedAt ? 1 : -1;
    if (a.endedAt && b.endedAt) {
      return b.endedAt.getTime() - a.endedAt.getTime();
    }
    return (
      GRAVE[a.severity] - GRAVE[b.severity] ||
      b.since.getTime() - a.since.getTime()
    );
  });
}

/**
 * One list out of what Flui wrote down in two places: the diagnoses of an
 * application and the alerts. The same problem told twice is one, and what is
 * only the effect of another is left out.
 */
export function problemsFrom(
  diagnoses: readonly DiagnosisRow[],
  alerts: readonly AlertEventEntity[],
  subjectOf: (row: DiagnosisRow | AlertEventEntity) => Subject | null,
  now: Date = new Date(),
): Problem[] {
  const bySubject = new Map<string, Problem[]>();
  const add = (subject: Subject | null, make: (s: Subject) => Problem) => {
    if (!subject) return;
    const key = subjectKey(subject);
    bySubject.set(key, [...(bySubject.get(key) ?? []), make(subject)]);
  };
  for (const d of diagnoses) add(subjectOf(d), (s) => ofDiagnosis(d, s));
  for (const a of alerts) {
    if (!NO_PROBLEM.has(a.alertname)) add(subjectOf(a), (s) => ofAlert(a, s));
  }
  return inOrder(
    [...bySubject.values()].flatMap((told) => foldOne(told, now.getTime())),
  );
}
