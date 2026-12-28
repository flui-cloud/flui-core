import type { StepFiles } from '../../step-scripts.core';
import { STEP_MINUTES } from '../../step-job.core';
import { saidIn } from './engine-copy';

const PRELUDE = String.raw`import os, sys, time

START = time.monotonic()


def refuse(why):
    print('FLUI_COPY_REFUSED=' + why, flush=True)
    sys.exit(4)


def tell(said):
    for name, value in said.items():
        print('FLUI_COPY_%s=%s' % (name, value), flush=True)


class Told(Exception):
    """The name of a request and a number, never what was in it."""

`;

const ENDING = String.raw`

try:
    copy()
except OSError:
    tell({'CUT': 'yes'})
    sys.exit(5)
except Exception as why:
    tell({'FAILED': why if isinstance(why, Told) else type(why).__name__})
    sys.exit(5)
`;

/** What runs beside the original, from its own `copy()`. When its server runs out of memory it is what goes. */
export const byPython = (script: string): StepFiles => ({
  main: [
    'echo 1000 2> /dev/null > /proc/self/oom_score_adj || true',
    'exec python3 -I /flui/copy.py',
  ].join('\n'),
  'copy.py': `${PRELUDE}\n${script}${ENDING}`,
});

/** One of these jobs has to end while there is still time to say how. */
export const MOST_MINUTES = STEP_MINUTES - 5;

/** Why it stopped, by what it was refused for; null when its output does not say. */
export function whyStopped(
  log: string,
  reasons: Readonly<Record<string, string>>,
): string | null {
  const refused = saidIn(log, 'REFUSED');
  if (refused) {
    const [why, what] = refused.split(' ');
    return (
      reasons[why]?.replace('%s', what ?? '') ??
      'It was refused for a reason Flui does not recognise.'
    );
  }
  if (saidIn(log, 'CUT')) {
    return 'The original, or the copy, stopped answering while the data was copied. Ask again.';
  }
  const failed = saidIn(log, 'FAILED');
  return failed
    ? `One of the two did not accept what the copy asked of it (${failed}). Ask again. If it ends the same way, leave this data out.`
    : null;
}

export const ROOM =
  'The copy has no room for it. Give the original a bigger volume, then ask again.';
export const SOURCE = 'The original did not answer. Ask again once it runs.';
export const UNREACHABLE = 'The copy did not answer.';
