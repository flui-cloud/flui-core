import {
  InstallProgress,
  InstallStep,
  formatStep,
  parseStepMarker,
} from './install-progress';

describe('following an installation step by step', () => {
  it('reads a step marker and ignores any other line', () => {
    expect(parseStepMarker('::flui-step:: 3/7 Starting the cluster')).toEqual({
      index: 3,
      total: 7,
      name: 'Starting the cluster',
    });
    expect(parseStepMarker('[INFO] Installing packages')).toBeNull();
    expect(parseStepMarker('echo "::flui-step:: 3/7 x" >> log')).toBeNull();
  });

  it('names the step and the total', () => {
    expect(formatStep({ index: 2, total: 7, name: 'Preparing storage' })).toBe(
      'Step 2 of 7 · Preparing storage',
    );
  });

  it('puts lines split across chunks back together', () => {
    const steps: InstallStep[] = [];
    const raw: string[] = [];
    const progress = new InstallProgress(
      (s) => steps.push(s),
      (l) => raw.push(l),
    );
    progress.push('apt done\n::flui-step:: 1/7 Prep');
    progress.push('aring the server\nhalf a li');
    expect(steps.map((s) => s.name)).toEqual(['Preparing the server']);
    expect(raw).toEqual(['apt done', '::flui-step:: 1/7 Preparing the server']);
    progress.flush();
    expect(raw.at(-1)).toBe('half a li');
  });

  it('tells when the installer wrote its last line, old or new', () => {
    let done = 0;
    const progress = new InstallProgress(
      () => undefined,
      () => undefined,
      () => done++,
    );
    progress.push('[2026-12-21 10:00:00] Bootstrap complete.\n');
    progress.push('::flui-done::\n');
    expect(done).toBe(2);
  });
});
