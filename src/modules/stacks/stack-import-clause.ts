import { parseStackManifest } from './core/stack-manifest.core';

/** Names the stack and its size for whoever is asked to allow an import. Read from an unchecked body. */
export function importStackClause(body: unknown): string | undefined {
  const text = (body as { manifest?: unknown } | null)?.manifest;
  if (typeof text !== 'string') return undefined;
  try {
    const { metadata, components } = parseStackManifest(text);
    const name = metadata.name.replace(/\s+/g, ' ').trim().slice(0, 80);
    const listed = components
      .slice(0, 6)
      .map((c) => c.name)
      .join(', ');
    const more =
      components.length > 6 ? ` and ${components.length - 6} more` : '';
    return `"${name}" with ${listed}${more}`;
  } catch {
    return undefined;
  }
}

/** Read strictly: anything but `true` is an import. */
export const importsPlanOnly = (body: unknown): boolean =>
  (body as { planOnly?: unknown } | null)?.planOnly === true;
