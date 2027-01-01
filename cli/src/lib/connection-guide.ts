import chalk from 'chalk';
import { CredentialField, CredentialValues } from './installation-providers';

interface GuideLink {
  label: string;
  url: string;
}

interface GuideRow {
  name: string;
  value?: string;
  mark?: 'copy' | 'not';
}

export interface GuideStep {
  title: string;
  why: string;
  do: { text: string; paste?: string; link?: GuideLink }[];
  shows?: { where: string; rows: GuideRow[] };
  fields?: string[];
  optional?: boolean;
}

export interface GuideCheck {
  pattern?: string;
  example?: string;
  mistakes?: { pattern: string; says: string }[];
}

export interface GuideCommand {
  open?: GuideLink;
  does: string;
  run: string;
  finds: Record<string, string>;
}

export interface ConnectionGuide {
  needs?: string;
  steps: GuideStep[];
  checks?: Record<string, GuideCheck>;
  command?: GuideCommand;
  remove?: string;
}

/** What looks wrong in a value, or nothing. Only the provider can be sure. */
export function doubtAbout(
  value: string,
  check?: GuideCheck,
): string | undefined {
  if (!check) return undefined;
  if (check.pattern && new RegExp(check.pattern).test(value)) return undefined;
  const mistake = check.mistakes?.find((m) =>
    new RegExp(m.pattern).test(value),
  );
  if (mistake) return mistake.says;
  if (!check.pattern) return undefined;
  return check.example
    ? `This does not look right. It should look like ${check.example}`
    : 'This does not look right.';
}

/** The values a command printed, taken out of everything it printed. */
export function foundIn(output: string, command: GuideCommand) {
  const values: CredentialValues = {};
  const joined = output.replaceAll(/\r?\n/g, '');
  for (const [key, pattern] of Object.entries(command.finds)) {
    const find = new RegExp(pattern);
    const value = (find.exec(output) ?? find.exec(joined))?.[1];
    if (value) values[key] = mended(value);
  }
  return values;
}

/** A terminal can break a long line where it ends, even inside a key in JSON. */
function mended(value: string): string {
  if (!value.startsWith('{')) return value;
  const whole = value.replaceAll(/\r?\n/g, '');
  return parses(value) || !parses(whole) ? value : whole;
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

const bold = (text: string) =>
  text.replaceAll(/\*\*(.+?)\*\*/g, (_, label: string) => chalk.bold(label));

const linkLine = (link?: GuideLink) =>
  link ? [`     ${chalk.cyan(link.url)}`] : [];

export function stepLines(step: GuideStep, at: number, of: number): string[] {
  const optional = step.optional ? chalk.dim(' (optional)') : '';
  return [
    '',
    `  ${chalk.dim(`Step ${at} of ${of}`)}  ${chalk.bold(step.title)}${optional}`,
    `  ${chalk.dim(step.why)}`,
    '',
    ...step.do.flatMap((action, i) => [
      `  ${i + 1}. ${bold(action.text)}`,
      ...(action.paste ? ['', action.paste, ''] : []),
      ...linkLine(action.link),
    ]),
    ...(step.shows ? ['', ...drawing(step.shows)] : []),
    '',
  ];
}

function drawing({ where, rows }: NonNullable<GuideStep['shows']>): string[] {
  const width = Math.max(...rows.map((row) => row.name.length));
  const lines = rows.map((row) => {
    const text = `${row.name.padEnd(width)}  ${row.value ?? ''}`.trimEnd();
    if (row.mark === 'copy') return `     ${chalk.green('→')} ${text}`;
    return `       ${chalk.dim(row.mark === 'not' ? `${text}  not this one` : text)}`;
  });
  return [`     ${chalk.dim(where)}`, ...lines];
}

export function commandLines(command: GuideCommand): string[] {
  return [
    '',
    `  ${command.does}`,
    ...(command.open
      ? ['', `  ${command.open.label}: ${chalk.cyan(command.open.url)}`]
      : []),
    '',
    '  Paste this there:',
    '',
    command.run,
    '',
  ];
}

/**
 * The steps still to do. A command also does those that only have buttons to
 * press; a value given beforehand says nothing about them.
 */
export function stepsLeft(
  guide: ConnectionGuide,
  values: CredentialValues,
  commanded: boolean,
): GuideStep[] {
  return guide.steps.filter((step) =>
    step.fields?.length
      ? step.fields.some((key) => values[key] === undefined)
      : !commanded,
  );
}

export function fieldsOf(
  step: GuideStep,
  fields: CredentialField[],
  values: CredentialValues,
): CredentialField[] {
  return (step.fields ?? [])
    .filter((key) => values[key] === undefined)
    .flatMap((key) => fields.find((field) => field.key === key) ?? []);
}
