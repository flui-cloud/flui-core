import chalk from 'chalk';
import { when } from './alert-history';

export interface ProblemView {
  id: string;
  subjectKind: string;
  subjectId: string | null;
  subjectName: string;
  cause: string;
  title: string;
  means: string;
  detail: string | null;
  severity: string;
  since: string;
  endedAt: string | null;
  endIsRough: boolean;
  times: number;
  diagnosisId: string | null;
}

export interface ProblemsView {
  problems: ProblemView[];
  open: number;
  infrastructure: boolean;
}

function lasted({ since, endedAt, endIsRough }: ProblemView): string {
  if (!endedAt) return `since ${when(since)} UTC`;
  const end = endIsRough ? 'last seen' : 'over';
  return `${when(since)} UTC, ${end} ${when(endedAt)}`;
}

function markOf({ endedAt, severity }: ProblemView): string {
  if (endedAt) return chalk.green('✓');
  return severity === 'critical' ? chalk.red('✖') : chalk.yellow('⚠');
}

/** One problem: what it is, what it means, and the command that goes on from there. */
export function problemLines(problem: ProblemView): string[] {
  const { title, means, detail, times, diagnosisId, endedAt } = problem;
  const said = [means, detail].filter((t): t is string => !!t);
  const more =
    diagnosisId && !endedAt && problem.subjectKind === 'application'
      ? [chalk.dim(`flui app crash "${problem.subjectName}" ${diagnosisId}`)]
      : [];
  return [
    `${markOf(problem)} ${chalk.bold(title)}`,
    ...[
      ...said,
      chalk.dim(`${lasted(problem)}${times > 1 ? `, ${times} times` : ''}`),
      ...more,
    ].map((line) => `  ${line}`),
  ];
}

export function problemsText(view: ProblemsView, past: boolean): string {
  if (!view.problems.length) {
    return past ? 'No problems on record.' : 'No problems now.';
  }
  return view.problems.map((p) => problemLines(p).join('\n')).join('\n\n');
}
