import * as yaml from 'js-yaml';

const MAX_LENGTH = 1_000_000;
const MAX_VALUES = 100_000;

/** The message is safe to show: it never repeats what the file says. */
export class UntrustedYamlError extends Error {}

/**
 * Reads YAML somebody else wrote. Aliases are allowed, but what they stand for
 * is counted every time they are used, before anything is written out in full:
 * a few lines that point at each other can be worth gigabytes.
 */
export function readUntrustedYaml(raw: string): unknown {
  if (raw.length > MAX_LENGTH) {
    throw new UntrustedYamlError(`longer than ${MAX_LENGTH} characters`);
  }
  try {
    return yaml.load(raw, { listener: expansionLimit() });
  } catch (error) {
    if (error instanceof UntrustedYamlError) throw error;
    throw new UntrustedYamlError(`it does not parse${yamlProblem(error)}`);
  }
}

/**
 * Where and why YAML did not parse. Never the message of the error: it repeats
 * the lines around, and they can hold a secret.
 */
export function yamlProblem(error: unknown): string {
  if (!(error instanceof yaml.YAMLException)) return '';
  const { reason, mark } = error;
  const why = /^[^"<:]*/.exec(reason ?? '')![0].replace(/[\s!]+$/, '');
  const at = mark ? ` at line ${mark.line + 1}, column ${mark.column + 1}` : '';
  return `${at}${why ? `: ${why}` : ''}`;
}

function expansionLimit() {
  const sizes = new Map<object, number>();
  let written = 0;

  return (event: yaml.EventType, state: yaml.State) => {
    if (event !== 'close') return;
    const { kind, result } = state as unknown as {
      kind: string | null;
      result: unknown;
    };
    if (!isCollection(result)) return;

    const isAlias = !kind;
    if (isAlias && !sizes.has(result)) {
      throw new UntrustedYamlError('a part of it contains itself');
    }
    if (!isAlias) {
      sizes.set(
        result,
        Object.values(result).reduce<number>(
          (sum, value) =>
            sum + (isCollection(value) ? (sizes.get(value) ?? 1) : 1),
          1,
        ),
      );
    }
    const size = sizes.get(result)!;
    if (isAlias) written += size;
    if (size > MAX_VALUES || written > MAX_VALUES) {
      throw new UntrustedYamlError('its aliases stand for too many values');
    }
  };
}

function isCollection(value: unknown): value is object {
  return (
    Array.isArray(value) ||
    Object.prototype.toString.call(value) === '[object Object]'
  );
}
