/** The line the installer writes as each of its steps begins: `::flui-step:: 3/7 Starting the cluster`. */
const STEP_MARKER = /^::flui-step:: (\d+)\/(\d+) (.+)$/;

/** The same marker, for Postgres to find inside a stored log. */
export const STEP_MARKER_SQL_PATTERN = String.raw`::flui-step:: ([0-9]+)/([0-9]+) ([^\n]+)`;

export interface InstallStep {
  index: number;
  total: number;
  name: string;
}

export function parseStepMarker(line: string): InstallStep | null {
  const match = STEP_MARKER.exec(line.trim());
  if (!match) return null;
  return { index: Number(match[1]), total: Number(match[2]), name: match[3] };
}

/**
 * The installer's last line: the explicit marker, or the sentence installers
 * written before it already ended with.
 */
export function isDoneMarker(line: string): boolean {
  const text = line.trim();
  return text === '::flui-done::' || /\bBootstrap complete\./.test(text);
}

export function formatStep(step: InstallStep): string {
  return `Step ${step.index} of ${step.total} · ${step.name}`;
}
