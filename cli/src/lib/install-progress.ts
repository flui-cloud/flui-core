import {
  InstallStep,
  isDoneMarker,
  parseStepMarker,
} from 'src/modules/infrastructure/operations/helpers/install-step.helper';

export {
  formatStep,
  isDoneMarker,
  parseStepMarker,
} from 'src/modules/infrastructure/operations/helpers/install-step.helper';
export type { InstallStep };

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
    private readonly done: () => void = () => undefined,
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
    else if (isDoneMarker(line)) this.done();
  }
}
