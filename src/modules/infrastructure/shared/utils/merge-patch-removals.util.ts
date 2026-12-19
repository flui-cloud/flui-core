const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

/** Kinds whose pod template Flui renders whole on every deploy. */
const PRUNED_KINDS = new Set([
  'Deployment',
  'StatefulSet',
  'DaemonSet',
  'CronJob',
]);

type JsonObject = Record<string, unknown>;

const isPlainObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function prunesDroppedFields(kind: unknown): boolean {
  return typeof kind === 'string' && PRUNED_KINDS.has(kind);
}

/** What the previous apply wrote, or null when the object carries no record of it. */
export function previousApplied(live: unknown): JsonObject | null {
  const raw = isPlainObject(live)
    ? (live.metadata as { annotations?: Record<string, string> } | undefined)
        ?.annotations?.[LAST_APPLIED]
    : undefined;
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * A JSON merge patch leaves alone every key it does not name, so a field the
 * previous apply wrote and this one no longer renders stays on the live
 * object. Each such key is set to null, which removes it, as `kubectl apply`
 * does from the same annotation. Arrays are replaced whole by the patch, so
 * nothing inside them is compared.
 */
export function withDroppedFieldsRemoved(
  previous: JsonObject | null,
  desired: JsonObject,
): JsonObject {
  const patch: JsonObject = { ...desired };
  if (!previous) return patch;
  for (const [key, before] of Object.entries(previous)) {
    if (!(key in desired)) {
      patch[key] = null;
      continue;
    }
    const now = desired[key];
    if (isPlainObject(before) && isPlainObject(now)) {
      patch[key] = withDroppedFieldsRemoved(before, now);
    }
  }
  return patch;
}
