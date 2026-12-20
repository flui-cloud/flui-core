const STEP_MARKER = /^::flui-step:: (\d+)\/(\d+) (.+)$/;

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

export function formatStep(step: InstallStep): string {
  return `Step ${step.index} of ${step.total} · ${step.name}`;
}

/**
 * Splits the installer's output into whole lines, hands every line to `raw`
 * and every step marker to `step`. A chunk may end mid-line; the rest waits
 * for the next chunk.
 */
export class InstallProgress {
  private pending = '';

  constructor(
    private readonly step: (step: InstallStep) => void,
    private readonly raw: (line: string) => void,
  ) {}

  push(chunk: string): void {
    const lines = (this.pending + chunk).split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) this.line(line);
  }

  flush(): void {
    if (this.pending) this.line(this.pending);
    this.pending = '';
  }

  private line(line: string): void {
    this.raw(line);
    const step = parseStepMarker(line);
    if (step) this.step(step);
  }
}
