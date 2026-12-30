import chalk from 'chalk';
import * as yaml from 'js-yaml';
import { StackImport } from './stack-client';

export type Values = Record<string, Record<string, string>>;

/** The values file, with what `--set` says on top. A value is never repeated in an error. */
export function givenValues(file?: string, set: string[] = []): Values {
  const values: Values = {};
  let read: unknown;
  try {
    read = file ? yaml.load(file) : {};
  } catch {
    throw new Error('The values file is not valid YAML.');
  }
  const map = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);
  if (read != null && !map(read)) throw new Error(SHAPE);
  for (const [component, own] of Object.entries(read ?? {})) {
    if (!map(own)) throw new Error(SHAPE);
    values[component] = {};
    for (const [variable, value] of Object.entries(own)) {
      if (typeof value !== 'string') {
        throw new Error(
          `Put the value of ${variable} of "${component}" in quotes in the values file.`,
        );
      }
      values[component][variable] = value;
    }
  }
  for (const pair of set) {
    const found = /^([^.=]+)\.([^=]+)=([\s\S]*)$/.exec(pair);
    if (!found) {
      throw new Error(
        `--set takes component.VARIABLE=value: --set api.LOG_LEVEL=debug (got "${pair.split('=')[0]}")`,
      );
    }
    const [, component, variable, value] = found;
    values[component] = { ...values[component], [variable]: value };
  }
  return values;
}

const SHAPE =
  'The values file is a map by component, then by variable. Example:\napi:\n  STRIPE_KEY: "..."';

const ACTIONS: Record<string, string> = {
  create: 'to create',
  finish: 'to finish',
  exists: 'already there',
  included: 'comes with it',
  blocked: 'blocked',
  created: 'started',
  failed: 'failed',
};

export function importLines(outcome: StackImport): string[] {
  const lines = ['', `   ${chalk.bold(outcome.name)}`, ''];
  for (const c of outcome.components) {
    const bad = c.action === 'blocked' || c.action === 'failed';
    const action = (ACTIONS[c.action] ?? c.action).padEnd(14);
    lines.push(
      `     ${chalk.bold(c.name.padEnd(24))} ${bad ? chalk.red(action) : action} ${chalk.dim(c.source)}`,
    );
    if (c.message) lines.push(`       ${c.message}`);
    if (c.missingVariables.length && !bad) {
      lines.push(
        chalk.yellow(
          `       Waits for a value: ${c.missingVariables.join(', ')}`,
        ),
      );
    }
  }
  if (outcome.sharedDependencies.length) {
    lines.push('', '   Shared, not part of the stack');
    for (const d of outcome.sharedDependencies) {
      const what = d.message ?? '';
      lines.push(
        `     ${chalk.bold(d.name.padEnd(24))} ${d.found ? what : chalk.red(what)}`,
      );
    }
  }
  for (const note of outcome.notes) lines.push('', `   ${note}`);
  lines.push('', ...endOf(outcome), '');
  return lines;
}

function endOf({ planOnly, ok, components }: StackImport): string[] {
  if (planOnly) {
    return [
      ok
        ? '   Nothing has been created yet.'
        : '   Nothing can be created until what is blocked is solved.',
    ];
  }
  if (!ok) {
    return [
      '   Not everything was created. Import the same file again to create only what is missing.',
    ];
  }
  const started = components.some((c) => c.action === 'created');
  return [
    started
      ? '   Builds and installs go on by themselves. Follow them with: flui app list'
      : '   Everything was already there.',
  ];
}
