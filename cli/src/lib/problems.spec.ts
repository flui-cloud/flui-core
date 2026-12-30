jest.mock('chalk', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => (text: string) => text }),
}));

import { ProblemView, problemLines, problemsText } from './problems';

const problem = (over: Partial<ProblemView> = {}): ProblemView => ({
  id: 'diagnosis-d1',
  subjectKind: 'application',
  subjectId: 'a1',
  subjectName: 'web',
  cause: 'no_room',
  title: 'web is waiting for a server with room',
  means: 'No server has room.',
  detail: null,
  severity: 'warning',
  since: '2026-12-29T10:00:00.000Z',
  endedAt: null,
  endIsRough: false,
  times: 1,
  diagnosisId: 'd1',
  ...over,
});

const text = (p: ProblemView) => problemLines(p).join('\n');

describe('flui problems', () => {
  it('says what is wrong, since when, and how to go on', () => {
    const said = text(problem({ times: 3 }));
    expect(said).toContain('web is waiting for a server with room');
    expect(said).toContain('since 2026-12-29 10:00 UTC, 3 times');
    expect(said).toContain('flui app crash "web" d1');
  });

  it('does not call over what only stopped being reported', () => {
    const endedAt = '2026-12-29T11:00:00.000Z';
    expect(text(problem({ endedAt }))).toContain('over 2026-12-29 11:00');
    expect(text(problem({ endedAt, endIsRough: true }))).toContain('last seen');
    expect(text(problem({ endedAt }))).not.toContain('flui app crash');
  });

  it('says so when there is none', () => {
    const none = { problems: [], open: 0, infrastructure: true };
    expect(problemsText(none, false)).toBe('No problems now.');
    expect(problemsText(none, true)).toBe('No problems on record.');
  });
});
