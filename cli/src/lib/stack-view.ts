import chalk from 'chalk';
import {
  Stack,
  StackDetail,
  StackSharedDependency,
  StackSuggestion,
} from './stack-client';

export const KEEPS_RUNNING =
  'Only the group goes. Its applications keep running, with their data.';

const CLONING: Record<string, string> = {
  making: 'being made as a copy',
  failed: 'a copy that stopped',
  needs_check: 'a copy whose data needs a check',
  leaving: 'a copy being removed',
};

/** What to say of a stack that is not finished. */
export function cloningNote({ cloning }: Stack): string {
  return cloning ? chalk.yellow(`  ${CLONING[cloning] ?? cloning}`) : '';
}

function heldNote({ copiedData }: Stack): string {
  if (!copiedData) return '';
  const asItIs = copiedData.notAnonymized ? ', as it is there' : '';
  return chalk.yellow(`  real data of ${copiedData.from}${asItIs}`);
}

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

export function stackListLines(stacks: Stack[]): string[] {
  const lines = [
    chalk.dim(
      `   ${'NAME'.padEnd(30)} ${'SHORT NAME'.padEnd(26)} ${'SAVED'.padEnd(7)} COMPONENTS`,
    ),
  ];
  for (const stack of stacks) {
    const names = stack.components.map((c) => c.name).join(', ') || '-';
    lines.push(
      `   ${stack.name.padEnd(30)} ${stack.slug.padEnd(26)} ${(stack.saved ? 'yes' : 'no').padEnd(7)} ${names}${stack.partial ? chalk.dim(' and others you cannot open') : ''}${cloningNote(stack)}${heldNote(stack)}`,
    );
  }
  if (stacks.some((s) => !s.saved)) {
    lines.push(
      '',
      chalk.dim(
        '   Not saved: an application or an install nobody has grouped. Group them with: flui stack create',
      ),
    );
  }
  return lines;
}

function sharedLine(dependency: StackSharedDependency): string {
  const known = dependency.deleted ? 'deleted' : 'not yours to open';
  const lost =
    dependency.deleted === undefined ? 'deleted, or not yours to open' : known;
  const what = dependency.unavailable
    ? lost
    : (dependency.address ?? dependency.applicationName);
  const copy =
    dependency.onCopy === 'ask'
      ? 'a copy asks what to use instead'
      : 'a copy uses the same one';
  return `     ${chalk.bold(dependency.name)}  ${what}  ${chalk.dim(copy)}`;
}

export function stackLines(stack: StackDetail): string[] {
  const lines = [
    `   ${chalk.bold(stack.name)}  ${chalk.dim(stack.slug)}${stack.saved ? '' : chalk.dim('  not saved')}${cloningNote(stack)}${heldNote(stack)}`,
    '',
    `   Components (${stack.components.length})`,
  ];
  for (const component of stack.components) {
    const [only, ...more] = component.applications;
    if (only && more.length === 0) {
      lines.push(
        `     ${chalk.bold(component.name)}  ${only.slug}  ${only.status}`,
      );
      continue;
    }
    lines.push(`     ${chalk.bold(component.name)}`);
    for (const app of component.applications) {
      lines.push(`       ${app.componentName}  ${app.slug}  ${app.status}`);
    }
  }
  if (stack.components.length === 0) lines.push(chalk.dim('     none'));
  if (stack.partial) {
    lines.push(chalk.yellow('   It also holds applications you cannot open.'));
  }
  if (stack.sharedDependencies.length > 0) {
    lines.push(
      '',
      '   Shared, not part of the stack',
      ...stack.sharedDependencies.map(sharedLine),
    );
  }
  for (const notice of stack.notices ?? []) {
    lines.push('', chalk.yellow(`   ! ${notice.message}`));
  }
  return lines;
}

const REASONS: Record<string, string> = {
  'same-install': 'installed together',
  'attached-service': 'attached service',
  'catalog-dependency': 'chosen when installing',
};

/** Why it is proposed. Names a variable, never what it holds. */
export function reasonOf(suggestion: StackSuggestion): string {
  const said = suggestion.reasons.map((reason) => {
    const how = reason.variable
      ? `variable ${reason.variable}`
      : (REASONS[reason.source] ?? reason.source);
    return reason.fromApplicationId === suggestion.applicationId
      ? `uses it: ${how}`
      : how;
  });
  return [...new Set(said)].join(', ');
}

/** What leaves the repositories when these applications leave the stack. Null when nothing does. */
export function previewFilesGo(
  stack: Pick<StackDetail, 'previewFiles'>,
  leaving: (applicationId: string) => boolean = () => true,
): string | null {
  const where = new Set(
    (stack.previewFiles ?? [])
      .filter((f) => leaving(f.applicationId))
      .map((f) => f.repository),
  );
  if (!where.size) return null;
  return `Flui also takes the files it added for previews out of ${[...where].join(', ')}, or opens a pull request there to do it.`;
}

export function dissolveQuestion(stack: Stack): string {
  const apps = stack.components.flatMap((c) => c.applications).length;
  return `   Dissolve ${chalk.bold(stack.name)} (${plural(apps, 'application')})? ${KEEPS_RUNNING}`;
}
