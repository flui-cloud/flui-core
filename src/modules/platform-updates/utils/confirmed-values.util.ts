import { InstallRecord } from './install-values.util';

const VALUE = /^[\w.:/@-]{1,253}$/;

export interface ConfirmContext {
  /** Every variable this release's manifests use. */
  placeholders: ReadonlySet<string>;
  secretVariables: ReadonlySet<string>;
  record: Pick<InstallRecord, 'values' | 'confirmed' | 'source'>;
}

/** Why a value a person offers is not recorded, or null when it may be. */
export function confirmRefusal(
  name: string,
  value: string,
  ctx: ConfirmContext,
): string | null {
  if (!ctx.placeholders.has(name)) {
    return `this release's manifests use no ${name}.`;
  }
  if (ctx.secretVariables.has(name)) {
    return 'a secret: only the installer supplies it, and it is never recorded from here.';
  }
  if (
    ctx.record.values?.[name] !== undefined &&
    !ctx.record.confirmed.includes(name)
  ) {
    return `already recorded by the ${ctx.record.source === 'installer' ? 'installer' : 'reconstruction'}, and not replaced.`;
  }
  if (!VALUE.test(value)) {
    return 'must be 1 to 253 characters among letters, digits and . _ : / @ -';
  }
  return null;
}

/** What Flui sees on the cluster for each name, without repeats or blanks. */
export function seenFor(
  names: string[],
  candidates: Record<string, string[]>,
): Record<string, string[]> {
  return Object.fromEntries(
    names.map((n) => [n, [...new Set((candidates[n] ?? []).filter(Boolean))]]),
  );
}
