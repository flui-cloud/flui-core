import { safe } from '@flui-cloud/semantic-surface';

const CONTROL = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;
const CONTROL_EXCEPT_NEWLINE = /(?!\n)[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;
const CODE_FENCE = /`{3,}/g;
const KEY_MAX = 128;

function cut(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/**
 * Text somebody other than Flui wrote — an application's output, a mail
 * server's answer, a repository's files, a database client's name, another
 * person's note, an upstream tool's error — made fit to put in front of a model.
 *
 * It is the Semantic Surface digest's own `safe()`, so a value reads the same
 * here as there: control characters and line breaks become spaces, angle
 * brackets are removed, whitespace collapses, and the value is cut at
 * `maxLength` with a closing `…` that says so. On top of it a run of three or
 * more backticks is folded to one, because that run is how a value closes a
 * Markdown code block and starts speaking outside it; and the bidirectional
 * overrides go with the other control characters, because they make the text a
 * model reads differ from the text a person sees.
 *
 * `null` and `undefined` come back as they are, so an absent field stays absent.
 */
export function untrusted(
  value: string | null | undefined,
  maxLength: number,
): string {
  if (value === null || value === undefined) return value;
  return safe(String(value).replaceAll(CONTROL, ' '), maxLength).replaceAll(
    CODE_FENCE,
    '`',
  );
}

/**
 * The multi-line form of `untrusted`, for a rendered manifest handed on to
 * another tool as its input. Line breaks, indentation and angle brackets stay,
 * since YAML reads `>` as a folded block and a manifest must still parse; every
 * other control character and the code fences go as in `untrusted`, and the
 * text is cut at `maxLength`.
 */
export function untrustedBlock(value: string, maxLength: number): string {
  const cleaned = String(value)
    .replaceAll(/\r\n?/g, '\n')
    .replaceAll(CONTROL_EXCEPT_NEWLINE, ' ')
    .replaceAll(CODE_FENCE, '`');
  return cut(cleaned, maxLength);
}

/**
 * `untrusted` applied to every string of a JSON-shaped value, keys included,
 * leaving numbers, booleans, `null` and the structure itself as they are — so
 * the model reads the shape the API answered with, minus what a third party
 * could have used to speak through it.
 *
 * `blocks` names the keys whose string values keep their lines
 * (`untrustedBlock`), each with its own cap.
 */
export function untrustedDeep<T>(
  value: T,
  maxLength: number,
  blocks: Readonly<Record<string, number>> = {},
): T {
  return clean(value, maxLength, new Map(Object.entries(blocks))) as T;
}

function clean(
  value: unknown,
  maxLength: number,
  blocks: ReadonlyMap<string, number>,
): unknown {
  if (typeof value === 'string') return untrusted(value, maxLength);
  if (Array.isArray(value)) {
    return value.map((item) => clean(item, maxLength, blocks));
  }
  if (!value || typeof value !== 'object' || value instanceof Date) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const block = blocks.get(key);
      return [
        untrusted(key, KEY_MAX),
        typeof item === 'string' && block !== undefined
          ? untrustedBlock(item, block)
          : clean(item, maxLength, blocks),
      ];
    }),
  );
}
