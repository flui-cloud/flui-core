import { ConnectionGuide } from './contract.generated';

const LONGEST_PATTERN = 300;
// Characters that move the cursor or turn the text around: with them a command
// could read differently from what gets pasted.
const HIDDEN =
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/;

/**
 * Whether a guide can be put in front of a person. It comes from a module, and
 * one that cannot be shown must not take the provider away with it.
 */
export function soundGuide(guide: ConnectionGuide): boolean {
  try {
    return (
      guide.steps.length > 0 &&
      !texts(guide).some((text) => HIDDEN.test(text)) &&
      links(guide).every((url) => url.startsWith('https://')) &&
      patterns(guide).every(usable) &&
      guide.steps.every((step) => !step.shows || step.shows.rows.length > 0)
    );
  } catch {
    return false;
  }
}

function texts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(texts);
}

function links({ steps, command }: ConnectionGuide): string[] {
  const inSteps = steps.flatMap((step) => step.do.map(({ link }) => link));
  return [...inSteps, command?.open].flatMap((link) => (link ? link.url : []));
}

function patterns({ checks, command }: ConnectionGuide): string[] {
  const checked = Object.values(checks ?? {}).flatMap((check) => [
    ...(check.pattern ? [check.pattern] : []),
    ...(check.mistakes ?? []).map((mistake) => mistake.pattern),
  ]);
  return [...checked, ...Object.values(command?.finds ?? {})];
}

function usable(pattern: string): boolean {
  return new RegExp(pattern).source.length <= LONGEST_PATTERN;
}
