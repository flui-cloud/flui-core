import chalk from 'chalk';

export interface ConfirmView {
  clusterId: string;
  confirmed: Record<string, string>;
  refused: Record<string, string>;
  seen: Record<string, string[]>;
  written: boolean;
}

/** `NAME=value` pairs from repeated `--set`; a pair that does not parse is named. */
export function parseSetFlags(sets: string[]): {
  values: Record<string, string>;
  errors: string[];
} {
  const values: Record<string, string> = {};
  const errors: string[] = [];
  for (const pair of sets) {
    const eq = pair.indexOf('=');
    const name = eq > 0 ? pair.slice(0, eq).trim() : '';
    const value = eq > 0 ? pair.slice(eq + 1).trim() : '';
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || !value) {
      errors.push(`"${pair}" is not NAME=value`);
      continue;
    }
    values[name] = value;
  }
  return { values, errors };
}

export function renderConfirm(
  result: ConfirmView,
  sets: string[],
  cluster?: string,
): string[] {
  const out = [''];
  for (const [name, value] of Object.entries(result.confirmed)) {
    out.push(`   ${name.padEnd(28)} ${chalk.bold(value)}`);
    out.push(...seenLines(result.seen[name]));
  }
  for (const [name, why] of Object.entries(result.refused)) {
    out.push(`   ${chalk.yellow(name.padEnd(28))} ${chalk.yellow(why)}`);
    out.push(...seenLines(result.seen[name]));
  }
  out.push('');
  if (Object.keys(result.refused).length > 0) {
    out.push(
      chalk.dim('   Nothing recorded: fix what is refused and run it again.\n'),
    );
    return out;
  }
  if (result.written) {
    out.push(
      `   ${chalk.green('Recorded as confirmed by you.')} ${chalk.dim('An update and flui env refresh-manifests now render the files that need it.')}\n`,
    );
    return out;
  }
  const target = cluster ? ` --cluster ${cluster}` : '';
  const again = sets.map((s) => `--set ${s}`).join(' ');
  out.push(
    chalk.dim(
      '   Nothing recorded. Check each value against what Flui sees on the cluster: it is used as you give it.',
    ),
  );
  out.push(
    chalk.dim(
      `   To record: flui env install-values${target} ${again} --apply\n`,
    ),
  );
  return out;
}

export function seenLines(seen: string[] | undefined): string[] {
  if (!seen?.length) return [];
  return [
    chalk.dim(`     ${''.padEnd(28)} seen on the cluster: ${seen.join(', ')}`),
  ];
}
