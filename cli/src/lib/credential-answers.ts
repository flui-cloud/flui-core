import { readFileSync } from 'node:fs';
import { CredentialField, CredentialValues } from './installation-providers';
import { promptInput, promptMaskedInput } from './prompts';
import { stdinValue } from './stdin-value';

/** An answer that can be given again. */
export class AnswerError extends Error {}

export async function fillMissing(
  fields: CredentialField[],
  values: CredentialValues,
  piped: boolean,
): Promise<CredentialValues> {
  for (const field of fields) {
    if (values[field.key] !== undefined) continue;
    const value = await answer(field, piped);
    if (value) values[field.key] = value;
  }
  return values;
}

export async function answer(
  field: CredentialField,
  piped: boolean,
): Promise<string | undefined> {
  if (field.secret && piped) {
    const value = stdinValue();
    if (!value) throw new Error('Nothing arrived on standard input.');
    return value;
  }
  if (!process.stdin.isTTY) {
    if (!field.required) return undefined;
    throw new Error(
      field.secret
        ? `${field.label} is missing: pipe it with --stdin, or pass --file ${field.key}=<path>.`
        : `${field.label} is missing: pass --field ${field.key}=<value>.`,
    );
  }
  if (field.format === 'json' || field.format === 'pem') {
    const path = await promptInput({
      message: `${labelOf(field)} — path of the file`,
      allowEmpty: !field.required,
    });
    return path ? contentOf(path.trim()) : undefined;
  }
  const value = field.secret
    ? await promptMaskedInput(labelOf(field))
    : await promptInput({
        message: labelOf(field),
        allowEmpty: !field.required,
      });
  if (value) return value.trim();
  if (field.required) throw new AnswerError(`${field.label} is required.`);
  return undefined;
}

function labelOf(field: CredentialField): string {
  return field.hint ? `${field.label} (${field.hint})` : field.label;
}

export function given(
  flags: { field?: string[]; file?: string[] },
  fields: CredentialField[],
): CredentialValues {
  return {
    ...parseFields(flags.field ?? [], fields),
    ...parseFiles(flags.file ?? [], fields),
  };
}

function contentOf(path: string): string {
  let content: string;
  try {
    content = readFileSync(path, 'utf8').trim();
  } catch (error) {
    throw new AnswerError(
      `${path} cannot be read: ${(error as Error).message}`,
    );
  }
  if (!content) throw new AnswerError(`${path} is empty.`);
  return content;
}

function parseFiles(
  pairs: string[],
  fields: CredentialField[],
): CredentialValues {
  return Object.fromEntries(
    pairs.map((pair) => {
      const { field, value } = split('--file', pair, fields);
      return [field.key, contentOf(value)];
    }),
  );
}

export function pipedTogether(fields: CredentialField[]): CredentialValues {
  let values: unknown;
  try {
    values = JSON.parse(stdinValue() ?? '');
  } catch {
    values = undefined;
  }
  if (typeof values !== 'object' || values === null) {
    const example = fields.map((f) => `"${f.key}": "…"`).join(', ');
    throw new Error(`Standard input must hold a JSON object: {${example}}.`);
  }
  const entries = Object.entries(values).map(([key, value]) => [
    key,
    typeof value === 'string' ? value : JSON.stringify(value),
  ]);
  const unknown = entries.find(([key]) => !fields.some((f) => f.key === key));
  if (unknown) {
    const known = fields.map((f) => f.key).join(', ');
    throw new Error(`${unknown[0]} is not a field: they are ${known}.`);
  }
  return Object.fromEntries(entries);
}

function split(flag: string, pair: string, fields: CredentialField[]) {
  const at = pair.indexOf('=');
  const key = at > 0 ? pair.slice(0, at) : '';
  const field = fields.find((f) => f.key === key);
  if (!field) {
    const known = fields.map((f) => f.key).join(', ');
    throw new Error(`${flag} ${pair}: the fields are ${known}.`);
  }
  return { field, value: pair.slice(at + 1) };
}

function parseFields(
  pairs: string[],
  fields: CredentialField[],
): CredentialValues {
  const values: CredentialValues = {};
  for (const pair of pairs) {
    const { field, value } = split('--field', pair, fields);
    if (field.secret) {
      throw new Error(
        `${field.label} is secret: pipe it with --stdin or answer the prompt, so it stays out of your shell history.`,
      );
    }
    values[field.key] = value;
  }
  return values;
}
