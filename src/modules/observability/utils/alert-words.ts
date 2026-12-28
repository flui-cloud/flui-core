import { AlertEventEntity } from '../entities/alert-event.entity';

/**
 * "Backup x failed: <provider error>" reads as a headline and a reason; only the
 * headline belongs in a title or a subject line.
 */
export function splitReason(summary: string): [string, string | null] {
  const at = summary.indexOf(': ');
  if (at <= 0) return [summary, null];
  return [summary.slice(0, at), summary.slice(at + 2).trim() || null];
}

/** A rule's name as a person would write it: `FluiNodeDown` is "Node down". */
export function ruleInWords(alertname: string): string {
  const words = alertname
    .replace(/^Flui(?=[A-Z])/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/\bcpu\b/g, 'CPU');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** What an alert says, for a list: one line, and what more there is to it. */
export function alertInWords(
  event: Pick<AlertEventEntity, 'alertname' | 'annotations'>,
): { headline: string; more: string | null } {
  const summary = event.annotations?.summary;
  if (!summary) {
    return {
      headline: ruleInWords(event.alertname),
      more: event.annotations?.description ?? null,
    };
  }
  const [headline, reason] = splitReason(summary);
  return { headline, more: reason ?? event.annotations?.description ?? null };
}
