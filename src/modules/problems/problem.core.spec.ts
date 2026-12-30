import { AlertEventEntity } from '../observability/entities/alert-event.entity';
import { CrashCategory } from '../scaling/enums/crash-category.enum';
import { DiagnosisSeverity } from '../scaling/enums/diagnosis-severity.enum';
import { DiagnosisRow, Subject, problemsFrom } from './problem.core';
import { CAUSES } from './problem.words';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 29, 10, minute));
const web: Subject = {
  kind: 'application',
  id: 'a1',
  name: 'web',
  clusterId: 'c1',
};

const diagnosis = (
  category: CrashCategory,
  from: number,
  to: number | null = null,
  over: Partial<DiagnosisRow> = {},
): DiagnosisRow => ({
  id: `${category}-${from}`,
  applicationId: 'a1',
  category,
  patternMatchedKey: null,
  severity: DiagnosisSeverity.WARNING,
  createdAt: at(from),
  resolvedAt: to === null ? null : at(to),
  ...over,
});

const alert = (
  alertname: string,
  from: number,
  to: number | null = null,
  over: Partial<AlertEventEntity> = {},
): AlertEventEntity =>
  ({
    id: `${alertname}-${from}`,
    alertname,
    severity: 'critical',
    status: to === null ? 'firing' : 'resolved',
    startsAt: at(from),
    endsAt: to === null ? null : at(to),
    lastSeenAt: at(from),
    annotations: { summary: 'Said by the rule', description: '4 of 10.' },
    ...over,
  }) as AlertEventEntity;

const from = (d: DiagnosisRow[], a: AlertEventEntity[] = [], now = at(50)) =>
  problemsFrom(d, a, () => web, now);

describe('problems', () => {
  it('says the cause, with and without the name', () => {
    const [p] = from([diagnosis(CrashCategory.UNSCHEDULABLE, 0)]);
    expect(p.title).toBe('web is waiting for a server with room');
    expect(p.short).toBe('Waiting for a server with room');
    expect(p.place).toBe('scaling');
    expect(p.endedAt).toBeNull();
  });

  it('tells one problem of three copies once, from its first moment', () => {
    const problems = from([
      diagnosis(CrashCategory.CRASH_LOOP, 5),
      diagnosis(CrashCategory.CRASH_LOOP, 2),
      diagnosis(CrashCategory.CRASH_LOOP, 9),
    ]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      times: 3,
      since: at(2),
      diagnosisId: 'crash_loop-9',
    });
  });

  it('keeps two episodes of the same problem apart', () => {
    const problems = from([
      diagnosis(CrashCategory.CRASH_LOOP, 0, 5),
      diagnosis(CrashCategory.CRASH_LOOP, 20),
    ]);
    expect(problems.map((p) => p.endedAt)).toEqual([null, at(5)]);
  });

  it('joins a diagnosis and the alert about the same thing, and keeps the evidence', () => {
    const [p, ...rest] = from(
      [diagnosis(CrashCategory.CRASH_LOOP, 3)],
      [alert('FluiAppCrashLooping', 1)],
    );
    expect(rest).toEqual([]);
    expect(p).toMatchObject({
      diagnosisId: 'crash_loop-3',
      severity: 'critical',
      since: at(1),
      detail: '4 of 10.',
    });
  });

  it('leaves out what another problem explains, and only that', () => {
    const causes = (d: DiagnosisRow[], a: AlertEventEntity[]) =>
      from(d, a).map((p) => p.cause);
    const down = alert('FluiAppDown', 4);
    expect(
      causes([diagnosis(CrashCategory.IMAGE_PULL_ERROR, 1)], [down]),
    ).toEqual(['image']);
    expect(causes([], [down, alert('FluiAppSlower', 4)]).sort()).toEqual([
      'down',
      'slow',
    ]);
    expect(
      causes([diagnosis(CrashCategory.IMAGE_PULL_ERROR, 1, 2)], [down]),
    ).toEqual(['down', 'image']);
  });

  it('does not let a cause that ended hide what is still wrong', () => {
    const image = diagnosis(CrashCategory.IMAGE_PULL_ERROR, 1, 5);
    const down = alert('FluiAppDown', 3);
    const causes = (now: Date) =>
      from([image], [down], now).map((p) => p.cause);
    expect(causes(at(30))).toEqual(['down', 'image']);
    expect(causes(at(7))).toEqual(['image']);
  });

  it.each([
    CrashCategory.OOM_KILLED,
    CrashCategory.CONFIG_ERROR,
    CrashCategory.PROBE_FAILURE,
  ])('says why it keeps stopping once, for %s', (category) => {
    const problems = from(
      [diagnosis(category, 3), diagnosis(CrashCategory.CRASH_LOOP, 4)],
      [alert('FluiAppCrashLooping', 1)],
    );
    expect(problems.map((p) => p.diagnosisId)).toEqual([`${category}-3`]);
  });

  it('uses the words of the rule for what has none of its own, and skips news', () => {
    const problems = from(
      [],
      [alert('FluiCertificateExpiring', 1), alert('FluiAppTrafficPeak', 1)],
    );
    expect(problems.map((p) => p.title)).toEqual(['Said by the rule']);
  });

  it('says when an end is only the last time it was seen', () => {
    const [p] = from(
      [],
      [alert('FluiAppSlower', 1, 6, { resolvedBy: 'timeout' })],
    );
    expect(p).toMatchObject({ endIsRough: true, endedAt: at(6) });
  });

  it('puts the open ones first, the gravest before the rest', () => {
    const problems = from(
      [diagnosis(CrashCategory.CONFIG_ERROR, 1, 30)],
      [
        alert('FluiAppSlower', 9, null, { severity: 'warning' }),
        alert('FluiAppHighErrorRate', 2),
      ],
    );
    expect(problems.map((p) => p.cause)).toEqual([
      'errors',
      'slow',
      'configuration',
    ]);
  });

  it('has words that read as a sentence', () => {
    for (const { says, means } of Object.values(CAUSES)) {
      expect(says).not.toMatch(/[.—]|\bpod|\bnode|container/i);
      expect(means).not.toMatch(/—|\bpod|\bnode|container/i);
    }
  });
});
